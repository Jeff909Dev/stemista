import { type DragItem, type Layout, type LaunchQuantize, type StemId, type TransportTick } from "@shared/contract";
import type { ClipRequest, ClipSet, GridFix, Key, Quality, Render, Settings } from "@shared/engine-api";
import type { Plugin } from "../bridge/types";
import { createEngineClient, type EngineResult } from "../engine/client";
import { BEATS_PER_BAR } from "../domain/grid";
import { clampView, fitView, follow as followView, pan, songExtent, zoomAt, zoomStep, type View } from "../domain/view";
import { peakPoints } from "../domain/waves";
import { barsLabel, type Region } from "../domain/loop";
import { roundBpm, sendRequest } from "../domain/lock";
import { DEFAULT_OPTIONS, flip, parseSavedUi, savedUiOf, type Options } from "../domain/options";
import { isActive } from "../domain/queue";
import { clipKey, clipRequest, currentRender, dragFiles, dragSource, keyPlanOf, sendBlock, sendRangeOf, songOf, startMark, targetBpmOf, viewOf, wantedRender } from "./derive";
import { createStore, createTransportStore, initialState, peaksKey, valueOf, type State } from "./model";

/** How often the loops ask the engine, and how long the UI waits before it acts, ms. */
export type Pace = {
  health: number;
  live: number;
  /** GET /live while the bridge is not connected. */
  liveIdle: number;
  /** GET /jobs while something is queued or running, and while nothing is. */
  jobsBusy: number;
  jobsIdle: number;
  /** A render is asked for after the song, tempo or key settings rest this long. */
  render: number;
  /** The loop's clips are asked for after the loop, the render or SEND rest this long. */
  clips: number;
  save: number;
  retry: number;
};

export const PACE: Pace = { health: 5000, live: 1000, liveIdle: 3000, jobsBusy: 1000, jobsIdle: 5000, render: 600, clips: 150, save: 400, retry: 2000 };


/** A sleep that `wake` ends early, so a loop asks again at once after the producer did something. */
function createWaker(timers: Set<ReturnType<typeof setTimeout>>) {
  let wakeUp: (() => void) | null = null;
  return {
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        timers.add(t);
        function done() {
          timers.delete(t);
          clearTimeout(t);
          wakeUp = null;
          resolve();
        }
        wakeUp = done;
      }),
    wake: () => wakeUp?.(),
  };
}

const STEM_WORD: Record<StemId, string> = { vocals: "VOCALS", drums: "DRUMS", bass: "BASS", piano: "PIANO", guitar: "GUITAR", other: "OTHER" };
export const stemWord = (stem: StemId): string => STEM_WORD[stem];

/**
 * The shell around the state: it feeds the store from the plugin's events and the engine's replies,
 * runs the loops that keep them fresh (health, Live, the queue), keeps the plugin playing the render
 * the screen asks for (debounced), with the mix, the loop, FOLLOW LIVE and the drag strip that go
 * with it, has the loop's clips cut for DRAG with SEND LOOP (debounced), and
 * turns what the producer does into engine calls and plugin commands. What it decides from the state
 * is in derive.ts and the domain modules.
 */
export function createController(plugin: Plugin, pace: Partial<Pace> = {}) {
  const p = { ...PACE, ...pace };
  const store = createStore<State>(initialState);
  const transport = createTransportStore();
  const client = createEngineClient(plugin.send);
  const { get, set } = store;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const unsubs: (() => void)[] = [];
  let stopped = false;

  const after = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return () => {
      clearTimeout(t);
      timers.delete(t);
    };
  };
  const healthWaker = createWaker(timers);
  const liveWaker = createWaker(timers);
  const jobsWaker = createWaker(timers);

  const setOptions = (change: Partial<Options>) => set((s) => ({ options: { ...s.options, ...change } }));
  const remote = <T>(r: EngineResult<T>, last: T | null) => (r.ok ? { status: "ok" as const, value: r.value } : { status: "failed" as const, error: r.error, last });

  // --- the plugin's events ----------------------------------------------------------------------------
  function onTransport(t: TransportTick) {
    transport.set(t);
    const host = get().host;
    const bpm = roundBpm(t.bpm);
    if (!host || host.bpm !== bpm || host.playing !== t.playing || host.sig[0] !== t.sig[0] || host.sig[1] !== t.sig[1]) set({ host: { bpm, sig: t.sig, playing: t.playing } });
    follow(t.songBeat);
  }

  /** When the producer last zoomed or panned: the view stops following the playhead for a while after. */
  let viewTouchedAt = -Infinity;
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  /** While the stems play the view pages after the playhead (domain/view.ts follow). */
  function follow(beat: number | null) {
    const s = get();
    const song = songOf(s);
    if (beat === null || !song) return;
    const e = songExtent(song);
    const view = viewOf(s);
    const next = followView(view, beat, e, now() - viewTouchedAt);
    if (next !== view) setOptions({ view: next });
  }

  // --- loops --------------------------------------------------------------------------------------------
  async function healthLoop() {
    while (!stopped) {
      const r = await client.health();
      if (stopped) return;
      set((s) => ({ health: remote(r, valueOf(s.health)) }));
      await healthWaker.sleep(p.health);
    }
  }

  async function liveLoop() {
    while (!stopped) {
      const r = await client.live();
      if (stopped) return;
      set((s) => ({ live: remote(r, valueOf(s.live)) }));
      await liveWaker.sleep(r.ok && r.value.connected ? p.live : p.liveIdle);
    }
  }

  const fetchingSongs = new Set<string>();
  async function fetchSong(id: string) {
    if (fetchingSongs.has(id)) return;
    fetchingSongs.add(id);
    const r = await client.song(id);
    fetchingSongs.delete(id);
    if (r.ok && !stopped) set((s) => ({ songs: { ...s.songs, [id]: r.value } }));
  }

  async function refreshJobs() {
    const r = await client.jobs();
    if (stopped) return null;
    set((s) => ({ jobs: remote(r, valueOf(s.jobs)) }));
    if (r.ok) {
      const songs = get().songs;
      r.value.forEach((j) => j.songId && j.state === "ready" && !songs[j.songId] && void fetchSong(j.songId));
    }
    return r;
  }

  async function jobsLoop() {
    while (!stopped) {
      const r = await refreshJobs();
      if (stopped || !r) return;
      await jobsWaker.sleep(r.ok && r.value.some(isActive) ? p.jobsBusy : p.jobsIdle);
    }
  }

  /** Asks until the engine answers: the settings and the song list are read once. */
  async function once<T>(read: () => Promise<EngineResult<T>>, apply: (r: EngineResult<T>) => void) {
    while (!stopped) {
      const r = await read();
      if (stopped) return;
      apply(r);
      if (r.ok) return;
      await new Promise<void>((resolve) => after(p.retry, resolve));
    }
  }

  // --- the song on screen ------------------------------------------------------------------------------
  /** Nothing on screen (a new instance, or the saved song is gone): the newest finished song shows. */
  function autoSelect() {
    const s = get();
    if (!s.hydrated || !s.songsLoaded || (s.options.songId && s.songs[s.options.songId])) return;
    const jobs = valueOf(s.jobs) ?? [];
    const fromJob = jobs.find((j) => j.state === "ready" && j.songId && s.songs[j.songId])?.songId;
    const newest = Object.values(s.songs).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id;
    const id = fromJob ?? newest;
    if (id && id !== s.options.songId) selectSong(id);
  }

  function selectSong(id: string) {
    if (get().options.songId === id) return;
    setOptions({ songId: id, view: null, loopRegion: null, loop: false, shift: null });
    set({ cueBeat: null });
  }

  /**
   * Each stem's peaks: the source stem's as soon as the song shows (drawn through its beat map), then
   * the loaded render's (its straight grid at the target tempo, what plays), about 64 a bar.
   */
  const fetchingPeaks = new Set<string>();
  function syncPeaks() {
    const s = get();
    const song = songOf(s);
    if (!song) return;
    const render = currentRender(s);
    for (const { stem } of song.stems) {
      const asks: [string | null, number][] = [[null, peakPoints((song.analysis.bars + song.analysis.preBars) * BEATS_PER_BAR)]];
      if (render) asks.push([render.id, peakPoints(render.beats)]);
      for (const [renderId, points] of asks) {
        const key = peaksKey(song.id, stem, renderId);
        if (s.peaks[key] || fetchingPeaks.has(key)) continue;
        fetchingPeaks.add(key);
        void client.peaks(song.id, stem, points, renderId).then((r) => {
          fetchingPeaks.delete(key);
          if (r.ok && !stopped) set((st) => ({ peaks: { ...st.peaks, [key]: r.value } }));
        });
      }
    }
  }

  // --- the render the plugin plays -----------------------------------------------------------------------
  let asked: string | null = null;
  let cancelRender: (() => void) | null = null;
  function syncRender() {
    const want = wantedRender(get());
    if (!want || asked === want.key) return;
    asked = want.key;
    cancelRender?.();
    if (get().loaded?.key === want.key) {
      set({ render: { status: "done", key: want.key } });
      return;
    }
    set({ render: { status: "waiting", key: want.key } });
    cancelRender = after(p.render, () => void render(want));
  }

  async function render(want: NonNullable<ReturnType<typeof wantedRender>>) {
    set({ render: { status: "rendering", key: want.key } });
    const r = await client.render(want.song.id, want.request);
    if (stopped || asked !== want.key) return;
    if (!r.ok) return set({ render: { status: "failed", key: want.key, error: r.error } });
    await load(r.value, want.song.id, want.key);
  }

  async function load(render: Render, songId: string, key: string) {
    if (get().plugin?.player?.renderId !== render.id) {
      const loaded = await plugin.send({ type: "stems.load", songId, renderId: render.id, bpm: render.bpm, firstBeat: render.firstBeat, files: render.files });
      if (stopped || asked !== key) return;
      if (!loaded.ok) return set({ render: { status: "failed", key, error: { message: loaded.error, fix: null, status: null } } });
    }
    set({ loaded: { songId, key, render }, render: { status: "done", key } });
    // A new render starts from the plugin's fresh mix: the mutes and solos go again, so they stay.
    for (const { stem } of render.files) void plugin.send({ type: "stems.mix", stem, mute: get().options.mute.includes(stem), solo: get().options.solo.includes(stem) });
  }

  let loopSent: string | null = null;
  function syncLoop() {
    const s = get();
    if (!currentRender(s) || !s.loaded) return;
    const loop = s.options.loop && s.options.loopRegion ? s.options.loopRegion : null;
    const key = JSON.stringify([s.loaded.render.id, loop]);
    if (key === loopSent) return;
    loopSent = key;
    void plugin.send({ type: "stems.loop", loop });
  }

  /**
   * FOLLOW LIVE: the plugin starts the stems from the start mark when Live starts, and stops them when
   * it stops; told again whenever the mark or the render moves. Off: follow null.
   */
  let followSent: string | null = null;
  function syncFollow() {
    const s = get();
    const render = currentRender(s);
    if (!s.hydrated || (s.options.followHost && !render)) return;
    const follow = s.options.followHost && render ? { fromBeat: startMark(s) } : null;
    const key = JSON.stringify(follow && render ? [render.id, follow.fromBeat] : null);
    if (key === followSent) return;
    followSent = key;
    void plugin.send({ type: "stems.follow", follow });
  }

  /**
   * With SEND LOOP the loop is cut from the render as soon as the loop, the render or SEND change (after
   * they rest `clips` ms), so DRAG and the lane grips know their files before the mouse press. Each
   * set that came in is kept by its request; a failure is asked for again on the next change.
   */
  const clipSets = new Map<string, ClipSet>();
  let clipsAsked: string | null = null;
  let cancelClips: (() => void) | null = null;
  function syncClips() {
    const s = get();
    const song = songOf(s);
    const request = clipRequest(s);
    const key = song && request ? clipKey(song.id, request) : null;
    if (key === clipsAsked) return;
    clipsAsked = key;
    cancelClips?.();
    cancelClips = null;
    if (!song || !request || !key) return set({ clips: { status: "idle" } });
    const known = clipSets.get(key);
    if (known) return set({ clips: { status: "ready", key, set: known } });
    set({ clips: { status: "cutting", key } });
    cancelClips = after(p.clips, () => void cut(song.id, request, key));
  }

  async function cut(songId: string, request: ClipRequest, key: string) {
    const r = await client.clips(songId, request);
    if (stopped || clipsAsked !== key) return;
    const fits = r.ok && r.value.renderId === request.renderId && r.value.startBeat === request.startBeat && r.value.endBeat === request.endBeat && request.stems.every((st) => r.value.files.some((f) => f.stem === st));
    if (r.ok && fits) {
      clipSets.set(key, r.value);
      if (clipSets.size > 32) clipSets.delete(clipSets.keys().next().value as string);
      return set({ clips: { status: "ready", key, set: r.value } });
    }
    const error = r.ok ? { message: "The engine cut other bars or stems than asked.", fix: null, status: null } : r.error;
    set({ clips: { status: "failed", key, error } });
  }

  /**
   * The native drag strip under the page: one chip per stem, named by its stem, of what the lane grips
   * drag now (the render's WAVs, or the loop's clips with SEND LOOP); none while the loop is being cut.
   */
  let dragSent: string | null = null;
  function syncDrag() {
    const src = dragSource(get());
    const bars = src.status === "ready" && src.range ? ` · ${barsLabel(src.range)}` : "";
    const items: DragItem[] = src.status === "ready" ? src.files.map((f) => ({ id: f.stem, file: f.file, label: `${stemWord(f.stem)}${bars}` })) : [];
    const key = JSON.stringify(items);
    if (key === dragSent) return;
    dragSent = key;
    void plugin.send({ type: "drag.set", items });
  }

  let savedOptions: Options | null = null;
  let cancelSave: (() => void) | null = null;
  function syncSave() {
    const s = get();
    if (!s.hydrated || s.options === savedOptions) return;
    if (savedOptions === null) {
      savedOptions = s.options;
      return;
    }
    savedOptions = s.options;
    cancelSave?.();
    cancelSave = after(p.save, () => void plugin.send({ type: "state.save", ui: savedUiOf(get().options) }));
  }

  function sync() {
    if (stopped) return;
    autoSelect();
    syncPeaks();
    syncRender();
    syncLoop();
    syncFollow();
    syncClips();
    syncDrag();
    syncSave();
  }

  // --- what the producer does ------------------------------------------------------------------------
  const playerOf = () => get().plugin?.player ?? null;
  const sounding = () => {
    const pl = playerOf();
    return !!pl && pl.songId === get().options.songId && pl.status !== "stopped";
  };

  /** PLAY: the stems start from the start mark at the LAUNCH boundary. */
  function play() {
    const s = get();
    if (!currentRender(s)) return;
    void plugin.send({ type: "stems.play", fromBeat: startMark(s), launch: s.options.launch });
  }

  /** A view the producer chose: kept inside the song, and the playhead leaves it alone for a while. */
  function userView(next: (v: View, e: ReturnType<typeof songExtent>) => View) {
    const s = get();
    const song = songOf(s);
    if (!song) return;
    viewTouchedAt = now();
    setOptions({ view: next(viewOf(s), songExtent(song)) });
  }

  const actions = {
    setOptions,
    selectSong,
    togglePlay() {
      if (sounding()) void plugin.send({ type: "stems.stop" });
      else play();
    },
    setLaunch: (launch: LaunchQuantize) => setOptions({ launch }),
    /** LOOP: off keeps the region; on brings it back, or loops the bars on screen when none was drawn. */
    toggleLoop() {
      const s = get();
      if (s.options.loop) return setOptions({ loop: false });
      const song = songOf(s);
      if (s.options.loopRegion || !song) return setOptions({ loop: !!s.options.loopRegion });
      const v = viewOf(s);
      const e = songExtent(song);
      const startBeat = Math.max(e.startBeat, Math.ceil(v.startBeat / BEATS_PER_BAR - 1e-9) * BEATS_PER_BAR);
      const endBeat = Math.min(e.endBeat, Math.max(startBeat + BEATS_PER_BAR, Math.floor((v.startBeat + v.beats) / BEATS_PER_BAR + 1e-9) * BEATS_PER_BAR));
      setOptions({ loop: true, loopRegion: { startBeat, endBeat } });
    },
    /** A loop drawn, resized or moved with the mouse: LOOP turns on with it. */
    setLoopRegion(region: Region) {
      setOptions({ loop: true, loopRegion: region });
      if (sounding()) play();
    },
    /** − and +: half or double the span, around the view's centre. */
    zoom: (dir: 1 | -1) => userView((v, e) => zoomStep(v, dir, e)),
    /** The wheel (⌘ with it too) and a pinch: zoom by `factor` around the beat under the mouse. */
    zoomAround: (factor: number, anchor: number) => userView((v, e) => zoomAt(v, factor, anchor, e)),
    /** FIT: the whole song. */
    fit: () => userView((_v, e) => fitView(e)),
    panBy: (deltaBeats: number) => userView((v, e) => pan(v, deltaBeats, e)),
    /** The overview's window dragged or clicked: this view, its span kept. */
    setView: (view: View) => userView((_v, e) => clampView(view, e)),
    /** A click on the ruler or a lane: playback starts here; while it plays, again from here at the next LAUNCH boundary. */
    cue(beat: number) {
      set({ cueBeat: beat });
      if (sounding() && !(get().options.loop && get().options.loopRegion)) play();
    },
    toggleMute(stem: StemId) {
      const mute = flip(get().options.mute, stem);
      setOptions({ mute });
      if (currentRender(get())) void plugin.send({ type: "stems.mix", stem, mute: mute.includes(stem) });
    },
    toggleSolo(stem: StemId) {
      const solo = flip(get().options.solo, stem);
      setOptions({ solo });
      if (currentRender(get())) void plugin.send({ type: "stems.mix", stem, solo: solo.includes(stem) });
    },
    toggleSend: (stem: StemId) => setOptions({ sendOff: flip(get().options.sendOff, stem) }),
    /** The send bar's DRAG: the stems whose LED is on, of the range SEND says, as WAVs into Live. */
    drag() {
      const files = dragFiles(get()).map((f) => f.file);
      if (files.length) void plugin.send({ type: "drag.start", files });
    },
    /** A lane's grip: that stem, of the range SEND says. */
    dragStem(stem: StemId) {
      const src = dragSource(get());
      const file = src.status === "ready" ? src.files.find((f) => f.stem === stem)?.file : undefined;
      if (file) void plugin.send({ type: "drag.start", files: [file] });
    },
    reveal: (file: string) => void plugin.send({ type: "reveal", file }),

    async addLinks(text: string): Promise<boolean> {
      if (!text.trim() || get().links.adding) return false;
      const settings = valueOf(get().settings);
      set({ links: { adding: true, error: null } });
      const r = await client.addJobs({ text, layout: settings?.layout ?? 4, quality: settings?.quality ?? "best" });
      set({ links: { adding: false, error: r.ok ? null : r.error } });
      if (r.ok) set((s) => ({ jobs: { status: "ok", value: [...r.value, ...(valueOf(s.jobs) ?? []).filter((j) => !r.value.some((n) => n.id === j.id))] } }));
      jobsWaker.wake();
      return r.ok;
    },
    clearLinksError: () => set((s) => ({ links: { ...s.links, error: null } })),
    async retryJob(id: string) {
      await client.retryJob(id);
      jobsWaker.wake();
    },
    async removeJob(id: string) {
      await client.removeJob(id);
      jobsWaker.wake();
    },
    async clearDone() {
      const r = await client.clearDone();
      if (r.ok) set({ jobs: { status: "ok", value: r.value } });
      jobsWaker.wake();
    },

    async setLayout(layout: Layout) {
      await putSettings({ layout });
    },
    async setQuality(quality: Quality) {
      await putSettings({ quality });
    },

    async fixGrid(op: GridFix["op"]) {
      const song = songOf(get());
      if (!song || get().fixing.busy) return;
      set({ fixing: { busy: true, error: null } });
      const r = await client.fixGrid(song.id, op);
      set((s) => ({ fixing: { busy: false, error: r.ok ? null : r.error }, ...(r.ok ? { songs: { ...s.songs, [song.id]: r.value } } : {}) }));
    },
    async fixKey(key: Key | null) {
      const song = songOf(get());
      if (!song || get().fixing.busy) return;
      set({ fixing: { busy: true, error: null } });
      const r = await client.fixKey(song.id, key);
      set((s) => ({ fixing: { busy: false, error: r.ok ? null : r.error }, ...(r.ok ? { songs: { ...s.songs, [song.id]: r.value } } : {}) }));
      if (r.ok) setOptions({ shift: null });
    },

    async sendToLive() {
      const s = get();
      const song = songOf(s);
      const plan = keyPlanOf(s, song);
      const bpm = targetBpmOf(s, song);
      if (sendBlock(s) || !song || !plan || bpm === null) return;
      const request = sendRequest(song, bpm, plan, s.options, sendRangeOf(s));
      set({ send: { status: "sending", request } });
      const r = await client.send(song.id, request);
      if (stopped) return;
      set({ send: r.ok ? { status: "sent", request, result: r.value } : { status: "failed", error: r.error } });
      liveWaker.wake();
    },
    dismissSend: () => set({ send: { status: "idle" } }),
    /** A failed render, asked for again. */
    retryRender() {
      asked = null;
      sync();
    },
    /** The header's bridge status: ask the engine again now. */
    checkBridge() {
      healthWaker.wake();
      liveWaker.wake();
    },
  };

  async function putSettings(change: Partial<Settings>) {
    const before = valueOf(get().settings);
    if (!before) return;
    const next = { ...before, ...change };
    set({ settings: { status: "ok", value: next } });
    const r = await client.putSettings(next);
    if (stopped) return;
    set({ settings: r.ok ? { status: "ok", value: r.value } : { status: "failed", error: r.error, last: before } });
  }

  function start() {
    unsubs.push(
      plugin.on("state", (ps) => {
        if (get().hydrated) return set({ plugin: ps });
        set({ plugin: ps, hydrated: true, options: parseSavedUi(ps.savedUi) ?? DEFAULT_OPTIONS });
      }),
      plugin.on("transport", onTransport),
      store.subscribe(sync),
    );
    void plugin.send({ type: "ui.ready" });
    void healthLoop();
    void liveLoop();
    void jobsLoop();
    void once(client.settings, (r) => set((s) => ({ settings: remote(r, valueOf(s.settings)) })));
    void once(client.songs, (r) => {
      if (r.ok) set((s) => ({ songsLoaded: true, songs: { ...Object.fromEntries(r.value.map((song) => [song.id, song])), ...s.songs } }));
    });
  }

  function dispose() {
    stopped = true;
    unsubs.splice(0).forEach((u) => u());
    timers.forEach(clearTimeout);
    timers.clear();
  }

  return { store, transport, actions, start, dispose, viewOf: () => viewOf(get()) };
}

export type Controller = ReturnType<typeof createController>;
export type Actions = Controller["actions"];
