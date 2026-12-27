import { STEM_IDS, type DragItem, type Layout, type LaunchQuantize, type StemId, type TransportTick } from "@shared/contract";
import type { ClipRequest, ClipSet, GridFix, Key, Quality, Render, Settings } from "@shared/engine-api";
import type { Plugin } from "../bridge/types";
import { createEngineClient, type EngineResult } from "../engine/client";
import { BEATS_PER_BAR } from "../domain/grid";
import { clampView, fitView, follow as followView, pan, songExtent, zoomAt, zoomStep, type View } from "../domain/view";
import { peakPoints } from "../domain/waves";
import { barsLabel, doubleRegion, halveRegion, jumpRegion, type Region } from "../domain/loop";
import { roundBpm, sendRequest } from "../domain/lock";
import { DEFAULT_OPTIONS, flip, keepSong, parseSavedUi, savedUiOf, type Kept, type Options } from "../domain/options";
import { isActive } from "../domain/queue";
import { regrid } from "../domain/regrid";
import { clipKey, clipRequest, currentRender, dragFiles, dragSource, isSounding, isSoundingHere, keyPlanOf, sendBlock, sendRangeOf, soloOf, songOf, startMark, targetBpmOf, viewOf, wantedRender } from "./derive";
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
  /** The loop's clips are asked for once the pointer has been at a way out this long. */
  clips: number;
  save: number;
  retry: number;
};

export const PACE: Pace = { health: 5000, live: 1000, liveIdle: 3000, jobsBusy: 1000, jobsIdle: 5000, render: 600, clips: 80, save: 400, retry: 2000 };

/** A song as it opens the first time. */
const NEW_SONG: Kept = { loop: false, loopRegion: null, sendRange: "song", view: null, shift: null, cueBeat: null };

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
 * with it, has the loop's clips cut for DRAG with SEND LOOP as the pointer nears a way out, and
 * turns what the producer does into engine calls and plugin commands. What it decides from the state
 * is in derive.ts and the domain modules.
 */
export function createController(plugin: Plugin, pace: Partial<Pace> = {}) {
  const p = { ...PACE, ...pace };
  const store = createStore<State>({ ...initialState, hostless: !!plugin.hostless });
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
    if (beat === null || !song || !isSoundingHere(s)) return;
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

  const fetchingSongs = new Map<string, Promise<void>>();
  function fetchSong(id: string): Promise<void> {
    const read = async () => {
      const r = await client.song(id);
      fetchingSongs.delete(id);
      if (r.ok && !stopped) set((s) => ({ songs: { ...s.songs, [id]: r.value } }));
    };
    const reading = fetchingSongs.get(id) ?? read();
    fetchingSongs.set(id, reading);
    return reading;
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

  /** What the song on screen keeps when it leaves, and those choices put back on the screen. */
  const keptNow = ({ options: { loop, loopRegion, sendRange, view, shift }, cueBeat }: State): Kept => ({ loop, loopRegion, sendRange, view, shift, cueBeat });
  const putBack = ({ cueBeat, ...choices }: Kept, options: Options): Pick<State, "options" | "cueBeat"> => ({ options: { ...options, ...choices }, cueBeat });

  /** Another song on screen: the one that leaves is kept as it is, the one that comes is as it was left. */
  function selectSong(id: string) {
    const s = get();
    const { songId, kept } = s.options;
    if (songId === id) return;
    const options = { ...s.options, songId: id, kept: songId && s.songs[songId] ? keepSong(kept, songId, keptNow(s)) : kept };
    set({ ...putBack(kept[id] ?? NEW_SONG, options), lastLoop: null });
  }

  /** Song `id`'s choices changed, on screen or kept: the engine can answer after another song was picked. */
  function changeSong(s: State, id: string, change: (k: Kept) => Kept): Partial<State> {
    if (s.options.songId === id) return putBack(change(keptNow(s)), s.options);
    const kept = s.options.kept[id];
    return kept ? { options: { ...s.options, kept: { ...s.options.kept, [id]: change(kept) } } } : {};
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
  /** The renders the engine made for this window: asked for again, it answers at once with the same files. */
  const made = new Set<string>();
  /** The render last handed to the plugin: what it plays or is reading, whatever st_state still says of the one before. */
  let handed: string | null = null;
  const inPlugin = (renderId: string) => {
    const player = get().plugin?.player ?? null;
    return (handed ?? player?.renderId) === renderId && !(player?.renderId === renderId && player.error);
  };
  /** A render is asked for once the tempo, the key and the song rest `render` ms; one made before, at once. */
  function syncRender() {
    const want = wantedRender(get());
    if (!want || asked === want.key) return;
    asked = want.key;
    cancelRender?.();
    const loaded = get().loaded;
    if (loaded?.key === want.key && inPlugin(loaded.render.id)) return set({ render: { status: "done", key: want.key } });
    if (made.has(want.key)) return void render(want);
    set({ render: { status: "waiting", key: want.key } });
    cancelRender = after(p.render, () => void render(want));
  }

  async function render(want: NonNullable<ReturnType<typeof wantedRender>>) {
    set({ render: { status: "rendering", key: want.key } });
    const r = await client.render(want.song.id, want.request);
    if (r.ok) made.add(want.key);
    if (stopped || asked !== want.key) return;
    if (!r.ok) return set({ render: { status: "failed", key: want.key, error: r.error } });
    await load(r.value, want.song.id, want.key);
  }

  async function load(render: Render, songId: string, key: string) {
    if (!inPlugin(render.id)) {
      handed = render.id;
      // Another song's render is not in the plugin from here on: back on that song, it loads again.
      if (get().loaded && get().loaded?.songId !== songId) set({ loaded: null });
      const loaded = await plugin.send({ type: "stems.load", songId, renderId: render.id, bpm: render.bpm, firstBeat: render.firstBeat, files: render.files });
      if (stopped || asked !== key) return;
      if (!loaded.ok) return set({ render: { status: "failed", key, error: { message: loaded.error, fix: null, status: null } } });
    }
    set({ loaded: { songId, key, render }, render: { status: "done", key } });
    // The plugin keeps every stem's mix through loads: the solo of a stem this song lacks would silence it.
    const { mute } = get().options;
    const solo = soloOf(get());
    for (const stem of STEM_IDS) void plugin.send({ type: "stems.mix", stem, mute: mute.includes(stem), solo: solo.includes(stem) });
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
   * With SEND LOOP the loop is cut from the render once the pointer (or the focus) has been at a way out
   * for `clips` ms: a cut takes some 20 ms, so DRAG and the lane grips know their files before the mouse
   * press, and a loop only listened to leaves no WAVs on the disk (the engine never deletes a cut, which
   * Live may be playing). Each set that came in is kept by its request; a failure is asked for again on
   * the next change.
   */
  const clipSets = new Map<string, ClipSet>();
  let clipsKey: string | null = null;
  let cancelClips: (() => void) | null = null;
  function syncClips() {
    const s = get();
    const song = songOf(s);
    const request = clipRequest(s);
    const key = song && request ? clipKey(song.id, request) : null;
    const wait = () => {
      cancelClips?.();
      cancelClips = null;
    };
    if (key !== clipsKey) {
      clipsKey = key;
      if (held?.key !== key) held = null;
      wait();
      const known = key ? clipSets.get(key) : undefined;
      // Setting it syncs again, and goes on below.
      return set({ clips: key && known ? { status: "ready", key, set: known } : { status: "idle" } });
    }
    if (!song || !request || !key || s.clips.status !== "idle") return;
    const go = () => {
      wait();
      void cut(song.id, request, key);
    };
    if (held) return go();
    if (!s.reaching) return wait();
    cancelClips ??= after(p.clips, go);
  }

  /**
   * A press on DRAG (null) or on a lane's grip whose loop is not cut yet: no move of the mouse was heard
   * before it, or it was quicker than the cut. The drag starts when the files are there, some 100 ms
   * later: the plugin starts one while the button is down, whenever it is asked.
   */
  let held: { stem: StemId | null; key: string } | null = null;
  function startDrag(stem: StemId | null) {
    held = null;
    const s = get();
    const src = dragSource(s);
    const song = songOf(s);
    const request = clipRequest(s);
    if (song && request && (src.status === "uncut" || src.status === "cutting")) {
      held = { stem, key: clipKey(song.id, request) };
      return syncClips();
    }
    const files = !stem ? dragFiles(s) : src.status === "ready" ? src.files.filter((f) => f.stem === stem) : [];
    if (files.length) void plugin.send({ type: "drag.start", files: files.map((f) => f.file) });
  }

  async function cut(songId: string, request: ClipRequest, key: string) {
    set({ clips: { status: "cutting", key } });
    const r = await client.clips(songId, request);
    if (stopped || clipsKey !== key) return;
    const fits = r.ok && r.value.renderId === request.renderId && r.value.startBeat === request.startBeat && r.value.endBeat === request.endBeat && request.stems.every((st) => r.value.files.some((f) => f.stem === st));
    if (r.ok && fits) {
      clipSets.set(key, r.value);
      if (clipSets.size > 32) clipSets.delete(clipSets.keys().next().value as string);
      set({ clips: { status: "ready", key, set: r.value } });
      if (held) startDrag(held.stem);
      return;
    }
    held = null;
    const error = r.ok ? { message: "The engine cut other bars or stems than asked.", fix: null, status: null } : r.error;
    set({ clips: { status: "failed", key, error } });
  }

  /**
   * The native drag strip under the page: one chip per stem, named by its stem, of what the lane grips
   * drag (the render's WAVs, or the loop's clips with SEND LOOP, without their files until it is cut).
   */
  let dragSent: string | null = null;
  function syncDrag() {
    const src = dragSource(get());
    const range = "range" in src ? src.range : null;
    const bars = range ? ` · ${barsLabel(range)}` : "";
    const soon = src.status === "uncut" || src.status === "cutting" ? (clipRequest(get())?.stems ?? []) : [];
    const files: { stem: StemId; file: string | null }[] = src.status === "ready" ? src.files : soon.map((stem) => ({ stem, file: null }));
    const items: DragItem[] = files.map((f) => ({ id: f.stem, file: f.file, label: `${stemWord(f.stem)}${bars}` }));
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
  const sounding = () => isSoundingHere(get());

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

  /** The loop set to `region`: LOOP and SEND LOOP turn on with it, and the one it replaces can come back. */
  function setLoop(region: Region) {
    const last = get().options.loopRegion;
    if (last && (last.startBeat !== region.startBeat || last.endBeat !== region.endBeat)) set({ lastLoop: last });
    setOptions({ loop: true, loopRegion: region, sendRange: "loop" });
  }

  /** The songs ready in the row, in its order. */
  const readySongs = () => (valueOf(get().jobs) ?? []).flatMap((j) => (j.state === "ready" && j.songId ? [{ job: j.id, song: j.songId }] : []));

  /** The producer's pick. A song that has just finished waits for its data, with the one on screen still there. */
  let picked: string | null = null;
  async function pickSong(id: string) {
    picked = id;
    if (!get().songs[id]) await fetchSong(id);
    if (!stopped && picked === id && get().songs[id]) selectSong(id);
  }

  const actions = {
    setOptions,
    selectSong: (id: string) => void pickSong(id),
    /** The pointer or the focus came to a way out, or left it (app.tsx). */
    reach: (reaching: boolean) => void (reaching !== get().reaching && set({ reaching })),
    /** STOP stops whatever sounds: the last song goes on while the one just picked renders. */
    togglePlay() {
      if (isSounding(get())) void plugin.send({ type: "stems.stop" });
      else play();
    },
    setLaunch: (launch: LaunchQuantize) => setOptions({ launch }),
    /**
     * LOOP: off keeps the region, dim, and SEND goes back to SONG (what is lit is what leaves); on brings
     * it back, or loops the bars on screen when none was drawn.
     */
    toggleLoop() {
      const s = get();
      if (s.options.loop) return setOptions({ loop: false, sendRange: "song" });
      const song = songOf(s);
      if (s.options.loopRegion) return setLoop(s.options.loopRegion);
      if (!song) return;
      const v = viewOf(s);
      const e = songExtent(song);
      const startBeat = Math.max(e.startBeat, Math.ceil(v.startBeat / BEATS_PER_BAR - 1e-9) * BEATS_PER_BAR);
      const endBeat = Math.min(e.endBeat, Math.max(startBeat + BEATS_PER_BAR, Math.floor((v.startBeat + v.beats) / BEATS_PER_BAR + 1e-9) * BEATS_PER_BAR));
      setLoop({ startBeat, endBeat });
    },
    /** A loop drawn, resized or moved with the mouse: LOOP and SEND LOOP turn on with it. */
    setLoopRegion(region: Region) {
      setLoop(region);
      if (sounding()) play();
    },
    /** ½ and ×2: the loop's length, from its start; what plays goes on inside it. */
    halveLoop() {
      const next = get().options.loopRegion && halveRegion(get().options.loopRegion!);
      if (next) setLoop(next);
    },
    doubleLoop() {
      const s = get();
      const song = songOf(s);
      const next = song && s.options.loopRegion && doubleRegion(s.options.loopRegion, songExtent(song));
      if (next) setLoop(next);
    },
    /** ‹ and ›: the loop moved by its own length, to hear the bars before or after; the lanes follow it. */
    jumpLoop(dir: 1 | -1) {
      const s = get();
      const song = songOf(s);
      const next = song && s.options.loopRegion && jumpRegion(s.options.loopRegion, dir, songExtent(song));
      if (!next) return;
      const v = viewOf(s);
      setLoop(next);
      if (next.startBeat < v.startBeat || next.endBeat > v.startBeat + v.beats) userView((view, e) => pan(view, (next.endBeat - next.startBeat) * dir, e));
      if (sounding()) play();
    },
    /** The loop the last one replaced, back; pressed again, the two swap. */
    lastLoop() {
      const last = get().lastLoop;
      if (last) actions.setLoopRegion(last);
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
    /**
     * A click on the ruler or a lane: playback starts here; while it plays, again from here at the next
     * LAUNCH boundary. With LOOP on, a click inside the loop plays from there and a click outside it
     * leaves the loop, which stays drawn for LOOP to bring back.
     */
    cue(beat: number) {
      const { loop, loopRegion, launch } = get().options;
      if (loop && loopRegion && beat >= loopRegion.startBeat && beat < loopRegion.endBeat) {
        if (sounding()) void plugin.send({ type: "stems.play", fromBeat: beat, launch });
        return;
      }
      if (loop) setOptions({ loop: false, sendRange: "song" });
      set({ cueBeat: beat });
      if (sounding()) play();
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
    drag: () => startDrag(null),
    /** A lane's grip: that stem, of the range SEND says. */
    dragStem: (stem: StemId) => startDrag(stem),
    /** The button went up: a drag still waiting for its loop does not start. */
    letGo() {
      held = null;
    },
    reveal: (file: string) => void plugin.send({ type: "reveal", file }),

    async addLinks(text: string): Promise<boolean> {
      if (!text.trim() || get().links.adding) return false;
      const settings = valueOf(get().settings);
      set({ links: { adding: true, error: null, leftOut: 0 } });
      const r = await client.addJobs({ text, layout: settings?.layout ?? 4, quality: settings?.quality ?? "best" });
      set({ links: { adding: false, error: r.ok ? null : r.error, leftOut: r.ok ? r.value.leftOut : 0 } });
      if (r.ok) set((s) => ({ jobs: { status: "ok", value: [...r.value.jobs, ...(valueOf(s.jobs) ?? []).filter((j) => !r.value.jobs.some((n) => n.id === j.id))] } }));
      jobsWaker.wake();
      return r.ok;
    },
    clearLinksNote: () => set((s) => ({ links: { ...s.links, error: null, leftOut: 0 } })),
    async retryJob(id: string) {
      await client.retryJob(id);
      jobsWaker.wake();
    },
    /** ×: off the row (a ready song stays in SONGS). The one on screen gives way to the next one ready. */
    async removeJob(id: string) {
      const ready = readySongs();
      const at = ready.findIndex((r) => r.job === id);
      const next = ready[at + 1] ?? ready[at - 1];
      if (at >= 0 && ready[at]?.song === get().options.songId && next) void pickSong(next.song);
      set((s) => (s.jobs.status === "ok" ? { jobs: { status: "ok", value: s.jobs.value.filter((j) => j.id !== id) } } : {}));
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
      if (!r.ok) return set({ fixing: { busy: false, error: r.error } });
      const to = regrid(song, r.value);
      set((s) => ({
        fixing: { busy: false, error: null },
        songs: { ...s.songs, [song.id]: r.value },
        ...changeSong(s, song.id, to.kept),
        ...(s.options.songId === song.id && s.lastLoop && { lastLoop: to.region(s.lastLoop) }),
        // Counted in other beats, the render of the grid before plays, loops and drags nothing of this one.
        ...(to.recounted && s.loaded?.songId === song.id && { loaded: null }),
      }));
    },
    async fixKey(key: Key | null) {
      const song = songOf(get());
      if (!song || get().fixing.busy) return;
      set({ fixing: { busy: true, error: null } });
      const r = await client.fixKey(song.id, key);
      if (!r.ok) return set({ fixing: { busy: false, error: r.error } });
      // The key match moves the stems again, not a shift set by hand for the key before.
      set((s) => ({ fixing: { busy: false, error: null }, songs: { ...s.songs, [song.id]: r.value }, ...changeSong(s, song.id, (k) => ({ ...k, shift: null })) }));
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
    dismissFix: () => set((s) => ({ fixing: { ...s.fixing, error: null } })),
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
