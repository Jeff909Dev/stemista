import type { Command, CommandResult, DragItem, EngineMethod, Level, PluginState, StemId, TransportTick } from "@shared/contract";
import { planKey, playbackRender, roundBpm } from "../../domain/lock";
import { DEFAULT_OPTIONS, parseSavedUi } from "../../domain/options";
import type { Plugin, PluginEventMap, PluginEventName, Unsubscribe } from "../types";
import { createMockEngine, type MockEngine, type MockEngineOptions } from "./engine";
import { createMockPlayer } from "./player";
import { buildScene, SCENES, type SceneName } from "./scenes";

/**
 * The in-browser plugin for `npm run dev`, the screenshot harness and the tests: what the plugin's
 * editor does (st_state, a 30 Hz st_transport, StemPlayer with FOLLOW LIVE, the drag strip, the saved state) with the
 * engine behind its `engine` command played by mock/engine.ts. Query parameters pick the world it
 * starts from (mockOptionsFromSearch): `?scene=processing&speed=4&hold=1&freeze=1`.
 */
export type MockOptions = MockEngineOptions & {
  scene: SceneName;
  /** How often st_transport fires, ms; 0: never by itself (tests call advance). */
  tickMs: number;
  /** The clock stands still: the transport, the player and the jobs keep where the scene put them. */
  freeze: boolean;
  /**
   * Another engine behind the `engine` command instead of the mock one: e2e-plugin.mjs's dry run
   * passes the real engine's HTTP API here.
   */
  engine?: (method: EngineMethod, path: string, body: unknown) => Promise<{ status: number; json: unknown }>;
};

export const DEFAULT_MOCK: MockOptions = { scene: "ready", speed: 1, hold: false, latency: 60, tickMs: 33, freeze: false };

/** `?scene=failed&speed=4&hold=1&freeze=1&latency=0`. */
export function mockOptionsFromSearch(search: string): MockOptions {
  const q = new URLSearchParams(search);
  const num = (key: string) => {
    const n = Number(q.get(key));
    return q.has(key) && Number.isFinite(n) && n >= 0 ? n : null;
  };
  const freeze = q.get("freeze") === "1";
  return {
    ...DEFAULT_MOCK,
    scene: SCENES.find((s) => s === q.get("scene")) ?? DEFAULT_MOCK.scene,
    speed: num("speed") || DEFAULT_MOCK.speed,
    hold: freeze || q.get("hold") === "1",
    latency: num("latency") ?? DEFAULT_MOCK.latency,
    freeze,
  };
}

export type MockPlugin = Plugin & {
  kind: "mock";
  engine: MockEngine;
  /** The next stems.load answer only once `hold` settles, or fail with `failure`. */
  loads: { hold: Promise<void> | null; failure: string | null };
  /** What the plugin was last told: for tests and the dev page. */
  inspect(): { state: PluginState; dragItems: DragItem[]; drags: string[][]; revealed: string[]; commands: Command[] };
  /** Moves the clock `ms` on and sends one st_transport. */
  advance(ms: number): void;
  /** Live's transport starts or stops, or changes tempo: with FOLLOW LIVE on, its start and stop drive the stems. */
  setHost(change: Partial<{ playing: boolean; bpm: number; ppq: number }>): void;
};

/**
 * What each stem played since the last tick, as the plugin meters it: a stem that sounds (not muted,
 * and soloed while any stem is) about -6 dBFS peak; a silent one is left out, as under -60 dB.
 */
function levelsOf(player: PluginState["player"]): Partial<Record<StemId, Level>> {
  if (!player || player.loading) return {};
  const anySolo = Object.values(player.mix).some((m) => m.solo);
  const out: Partial<Record<StemId, Level>> = {};
  for (const stem of player.stems) {
    const m = player.mix[stem];
    if (!m?.mute && (!anySolo || m?.solo)) out[stem] = { peak: -6, rms: -14.2 };
  }
  return out;
}

export function createMockPlugin(partial: Partial<MockOptions> = {}): MockPlugin {
  const options: MockOptions = { ...DEFAULT_MOCK, ...partial };
  const scene = buildScene(options.scene);
  const listeners: { [E in PluginEventName]: Set<(payload: PluginEventMap[E]) => void> } = { state: new Set(), transport: new Set() };
  const emit = <E extends PluginEventName>(event: E, payload: PluginEventMap[E]) => listeners[event].forEach((fn) => fn(payload));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  const host = { ...scene.transport, sig: [...scene.transport.sig] as [number, number] };
  /** The plugin's own clock, which plays the stems while Live is stopped. */
  let internal: number | null = null;
  const beatsPerBar = () => (host.sig[0] * 4) / host.sig[1];
  const hostBeat = () => (host.playing ? host.ppq : (internal ?? host.ppq));

  const engine = createMockEngine(scene.world, () => ({ bpm: host.bpm, sig: host.sig, playing: host.playing, ppq: host.ppq }), options);
  let state: PluginState = { engineStarting: false, player: null, savedUi: scene.savedUi, build: `${__ST_VERSION__} (mock)` };
  const player = createMockPlayer(() => {
    state = { ...state, player: player.state() };
    emit("state", state);
  });
  const loads: MockPlugin["loads"] = { hold: null, failure: null };
  let loadSerial = 0;
  let dragItems: DragItem[] = [];
  const drags: string[][] = [];
  const revealed: string[] = [];
  const commands: Command[] = [];

  // A scene that starts with stems playing: the render the UI will ask for, already loaded.
  if (scene.player) {
    const saved = parseSavedUi(scene.savedUi) ?? DEFAULT_OPTIONS;
    const song = engine.world.songs.find((s) => s.id === scene.player?.songId);
    const live = engine.world.live;
    if (song) {
      const plan = planKey(song.analysis.key.key, saved, { connected: true, tempo: host.bpm, sig: host.sig, playing: host.playing, songTime: host.ppq, key: live.key, scaleMode: live.scaleMode, lastClipEnd: live.lastClipEnd });
      const bpm = saved.tempoTarget === "song" ? roundBpm(song.analysis.bpm) : roundBpm(host.bpm);
      const render = engine.renderFor(song.id, playbackRender(song, bpm, plan, saved));
      if (render) {
        player.load({ type: "stems.load", songId: song.id, renderId: render.id, bpm: render.bpm, firstBeat: render.firstBeat, files: render.files });
        player.loaded(render.id);
        if (saved.loop && saved.loopRegion) player.loop(saved.loopRegion);
        if (scene.player.playing) player.play(scene.player.fromBeat, saved.launch, scene.player.launchAt, beatsPerBar());
      }
    }
  }

  function advance(ms: number) {
    if (!options.freeze && ms > 0) {
      const beats = (ms * host.bpm) / 60_000;
      if (host.playing) host.ppq += beats;
      else if (internal !== null) internal += beats;
    }
    const p = player.state();
    const active = !!p && p.status !== "stopped";
    if (!active && !host.playing) internal = null;
    const beat = hostBeat();
    const songBeat = player.tick(beat, host.bpm);
    const bar = beatsPerBar();
    const tick: TransportTick = {
      bpm: host.bpm,
      sig: host.sig,
      ppq: beat,
      barStartPpq: Math.floor(beat / bar) * bar,
      // As the plugin says it: playing while its own clock runs the stems, Live stopped or not.
      playing: host.playing || internal !== null,
      sampleRate: 48000,
      source: !host.playing && internal !== null ? "internal" : "host",
      songBeat,
      levels: songBeat === null ? {} : levelsOf(player.state()),
    };
    emit("transport", tick);
  }
  const ticker = options.tickMs > 0 ? setInterval(() => advance(options.tickMs), options.tickMs) : null;

  const ok = { ok: true } as const;

  /** As the plugin: the answer comes once the files are read, and a later load takes the place of this one. */
  async function load(cmd: Extract<Command, { type: "stems.load" }>): Promise<CommandResult> {
    const serial = ++loadSerial;
    const { hold, failure } = loads;
    player.load(cmd);
    await (hold ?? new Promise<void>((resolve) => later(Math.min(150, options.latency * 2), resolve)));
    if (serial !== loadSerial) return { ok: false, error: "A later stems.load replaced this one" };
    player.loaded(cmd.renderId, failure ?? undefined);
    return failure ? { ok: false, error: failure } : ok;
  }

  async function handle(cmd: Command): Promise<CommandResult> {
    commands.push(cmd);
    switch (cmd.type) {
      case "ui.ready":
        later(0, () => emit("state", state));
        return ok;
      case "engine":
        if (options.engine) {
          const reply = await options.engine(cmd.method, cmd.path, cmd.body).catch((e: unknown) => String(e));
          return typeof reply === "string" ? { ok: false, error: reply } : { ok: true, ...reply };
        }
        return { ok: true, ...(await engine.handle(cmd.method, cmd.path, cmd.body)) };
      case "stems.load":
        if (!cmd.files.length) return { ok: false, error: "stems.load needs at least one file" };
        return load(cmd);
      case "stems.unload":
        player.unload();
        return ok;
      case "stems.play":
        if (!player.state()) return { ok: false, error: "No stems are loaded" };
        if (!host.playing && internal === null) internal = host.ppq;
        player.play(cmd.fromBeat, cmd.launch, hostBeat(), beatsPerBar());
        return ok;
      case "stems.stop":
        player.stop();
        return ok;
      case "stems.mix": {
        const { stem, mute, solo, gainDb } = cmd;
        player.mix(stem, { ...(mute !== undefined && { mute }), ...(solo !== undefined && { solo }), ...(gainDb !== undefined && { gainDb }) });
        return ok;
      }
      case "stems.loop":
        player.loop(cmd.loop);
        return ok;
      case "stems.follow":
        player.follow(cmd.follow);
        return ok;
      case "drag.set":
        dragItems = cmd.items;
        return ok;
      case "drag.start":
        drags.push(cmd.files);
        return ok;
      case "state.save":
        state = { ...state, savedUi: cmd.ui };
        return ok;
      case "reveal":
        revealed.push(cmd.file);
        return ok;
    }
  }

  return {
    kind: "mock",
    engine,
    loads,
    send: <C extends Command>(cmd: C) => handle(cmd) as Promise<CommandResult<C["type"]>>,
    on<E extends PluginEventName>(event: E, listener: (payload: PluginEventMap[E]) => void): Unsubscribe {
      listeners[event].add(listener);
      return () => listeners[event].delete(listener);
    },
    inspect: () => ({ state, dragItems, drags, revealed, commands }),
    advance,
    setHost(change) {
      const starts = change.playing === true && !host.playing;
      const stops = change.playing === false && host.playing;
      Object.assign(host, change);
      const following = !!player.following() && !!player.state();
      if (starts) {
        internal = null;
        // FOLLOW LIVE: the host's first playing sample plays the start mark's beat of the bar, at once.
        if (following) player.followStart(Math.floor(host.ppq / beatsPerBar()) * beatsPerBar());
        else player.rearm(host.ppq, beatsPerBar());
      }
      if (stops && following) {
        internal = null;
        player.stop();
      }
    },
    dispose() {
      if (ticker) clearInterval(ticker);
      timers.forEach(clearTimeout);
      timers.clear();
      engine.dispose();
      listeners.state.clear();
      listeners.transport.clear();
    },
  };
}
