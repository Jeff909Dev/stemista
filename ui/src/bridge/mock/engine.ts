// stemista-engine's HTTP API (shared/engine-api.ts) in memory: jobs that move through their states on
// a clock, songs with their analysis, renders with a grid check, loops cut from them, Live's state as
// the bridge reads it, sends, and the errors each route answers with.

import { LAYOUTS, STEM_IDS, type EngineMethod, type StemId } from "@shared/contract";
import type { BridgeHealth, ClipSet, GridFix, Health, Job, JobState, Key, LiveState, Render, RenderRequest, SendRequest, SendResult, Settings, Song } from "@shared/engine-api";
import { downbeatIndex } from "../../domain/grid";
import { camelot } from "../../domain/keys";
import { linksIn } from "../../domain/queue";
import { gridFrom, hash, keyResult, makeRender, makeSong, peaksOf, peaksOfRender, type SongSpec } from "./make";

export type HttpReply = { status: number; json: unknown };

/** What a failing send, or a failing cut, answers. */
export type SendFailure = { status: number; error: string; fix: string | null };

/** What the mock engine holds: what a real one has on disk and in memory. */
export type World = {
  health: Health;
  /** What the bridge reads besides the transport: Live's Scale and the set's last clip. */
  live: { key: Key | null; scaleMode: boolean; lastClipEnd: number | null };
  settings: Settings;
  /** Newest first. */
  jobs: Job[];
  songs: Song[];
  /** The engine is off: every request fails with this. */
  down: SendFailure | null;
  /** The next sends fail with this. */
  sendFailure: SendFailure | null;
  /** The next renders fail with this. */
  renderFailure: SendFailure | null;
  /** The next sends never answer (the shots hold the busy state). */
  sendHangs: boolean;
  /** The next POST /songs/{id}/clips fail with this. */
  clipFailure: SendFailure | null;
  /** The next POST /songs/{id}/clips answer only once this settles (the tests hold CUTTING…). */
  clipHold: Promise<void> | null;
};

/** The host's transport as the bridge would read it from Live. */
export type HostReading = { bpm: number; sig: [number, number]; playing: boolean; ppq: number };

export type MockEngineOptions = {
  /** Every stage's length is divided by this: 1 is about 14 s a job. */
  speed: number;
  /** Jobs stand still where they are (the shots hold them). */
  hold: boolean;
  /** How long each reply takes, ms. */
  latency: number;
};

/** How long each running state takes at speed 1, ms. */
const STAGE_MS: Partial<Record<JobState, number>> = { downloading: 3000, separating: 8000, analyzing: 3000 };
const NEXT: Partial<Record<JobState, JobState>> = { downloading: "separating", separating: "analyzing", analyzing: "ready" };
const RENDER_MS = 450;
const CLIP_MS = 250;
const SEND_MS = 1400;
const TICK_MS = 100;

/** Links that fail, as YouTube fails them: the words in the URL pick the error. */
const LINK_FAILURES: { match: RegExp; state: JobState; error: string }[] = [
  { match: /age|restrict/i, state: "downloading", error: "This video is age-restricted and YouTube asks to sign in" },
  { match: /private/i, state: "downloading", error: "This video is private" },
  { match: /gone|removed/i, state: "downloading", error: "This video is unavailable" },
  { match: /oom|memory/i, state: "separating", error: "Out of memory while splitting" },
];

const TITLES = ["Late Night Groove (Club Mix)", "Sunrise Over Ibiza (Dub)", "Keep On Moving (Vocal Mix)", "Basement Jack (Original Mix)", "Deep Inside (Extended)", "Feel The Heat (Edit)"];
const KEYS: Key[] = [
  { root: 9, mode: "minor" },
  { root: 7, mode: "minor" },
  { root: 2, mode: "minor" },
  { root: 5, mode: "minor" },
  { root: 0, mode: "major" },
  { root: 4, mode: "minor" },
];

const err = (status: number, error: string, fix: string | null = null): HttpReply => ({ status, json: { error, fix } });
const ok = (json: unknown): HttpReply => ({ status: 200, json });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isKey = (v: unknown): v is Key => isRecord(v) && Number.isInteger(v.root) && (v.root as number) >= 0 && (v.root as number) <= 11 && (v.mode === "major" || v.mode === "minor");

function validRender(body: unknown): RenderRequest | string {
  if (!isRecord(body)) return "The body must be a RenderRequest.";
  const { bpm, shift, method, formant, pitchDrums, stems } = body;
  if (typeof bpm !== "number" || bpm < 40 || bpm > 250) return "bpm must be a number from 40 to 250.";
  if (!Number.isInteger(shift) || (shift as number) < -6 || (shift as number) > 6) return "shift must be a whole number from -6 to 6.";
  if (method !== "print" && method !== "warp") return 'method must be "print" or "warp".';
  if (typeof formant !== "boolean" || typeof pitchDrums !== "boolean") return "formant and pitchDrums must be booleans.";
  if (!Array.isArray(stems) || !stems.length || stems.some((s) => !STEM_IDS.includes(s))) return "stems must name at least one stem.";
  return { bpm, shift: shift as number, method, formant, pitchDrums, stems: stems as StemId[] };
}

export function createMockEngine(world: World, host: () => HostReading, options: MockEngineOptions) {
  let made = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const renders = new Map<string, Render>();
  const peaks = new Map<string, number[]>();
  /** Retried jobs: whatever made their link fail, the producer fixed it. */
  const forgiven = new Set<string>();

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (ms <= 0) return resolve();
      const t = setTimeout(() => {
        timers.delete(t);
        resolve();
      }, ms);
      timers.add(t);
    });

  // --- the job queue: one job runs at a time, the rest wait in order --------------------------------
  /** The work's order, which is not the list's: the list has the newest paste first. A scene's own queue is newest first. */
  const line = world.jobs.map((j) => j.id).reverse();
  const queued = () => world.jobs.filter((j) => j.state === "queued").sort((a, b) => line.indexOf(a.id) - line.indexOf(b.id));
  const renumber = () => {
    const order = queued().map((j) => j.id);
    world.jobs = world.jobs.map((j) => ({ ...j, position: j.state === "queued" ? order.indexOf(j.id) + 1 : null }));
  };
  const update = (id: string, change: Partial<Job>) => {
    world.jobs = world.jobs.map((j) => (j.id === id ? { ...j, ...change } : j));
  };

  function finish(job: Job) {
    const n = hash(job.url);
    const title = job.title ?? TITLES[n % TITLES.length]!;
    const spec: SongSpec = {
      id: `song-${job.id}`,
      title,
      url: job.url,
      bpm: Math.round((120 + (n % 900) / 100) * 100) / 100,
      bars: 128 + (n % 5) * 16,
      key: KEYS[n % KEYS.length]!,
      layout: job.layout,
      quality: job.quality,
      splitSec: job.quality === "best" ? 52 : 21,
      createdAt: new Date().toISOString(),
    };
    world.songs = [makeSong(spec), ...world.songs.filter((s) => s.id !== spec.id)];
    update(job.id, { state: "ready", progress: 1, songId: spec.id, title });
  }

  function step() {
    if (options.hold) return;
    let running = world.jobs.find((j) => STAGE_MS[j.state] !== undefined);
    if (!running) {
      const next = queued()[0];
      if (!next) return;
      update(next.id, { state: "downloading", progress: 0, position: null });
      renumber();
      running = world.jobs.find((j) => j.id === next.id)!;
    }
    const failure = forgiven.has(running.id) ? undefined : LINK_FAILURES.find((f) => f.match.test(running.url) && f.state === running.state);
    const progress = running.progress + (TICK_MS * options.speed) / (STAGE_MS[running.state] ?? 1);
    if (failure && progress > 0.35) return update(running.id, { state: "failed", error: failure.error, progress: 0.35 });
    // The title arrives with the video's metadata, early in the download.
    const title = running.title ?? (running.state === "downloading" && progress > 0.25 ? TITLES[hash(running.url) % TITLES.length]! : null);
    if (progress < 1) return update(running.id, { progress, title });
    const after = NEXT[running.state]!;
    if (after === "ready") return finish({ ...running, title });
    update(running.id, { state: after, progress: 0, title });
  }
  const clock = setInterval(step, TICK_MS);

  // --- Live, as the bridge reads it ------------------------------------------------------------------
  const connected = () => world.health.bridge.status === "connected";
  function liveState(): LiveState {
    if (!connected()) return { connected: false, tempo: null, sig: null, playing: false, songTime: null, key: null, scaleMode: false, lastClipEnd: null };
    const h = host();
    return {
      connected: true,
      tempo: h.bpm,
      sig: h.sig,
      playing: h.playing,
      songTime: Math.round(h.ppq * 1000) / 1000,
      key: world.live.scaleMode ? world.live.key : null,
      scaleMode: world.live.scaleMode,
      lastClipEnd: world.live.lastClipEnd,
    };
  }

  // --- songs -----------------------------------------------------------------------------------------
  const song = (id: string) => world.songs.find((s) => s.id === id);
  const saveSong = (next: Song) => {
    world.songs = world.songs.map((s) => (s.id === next.id ? next : s));
    return next;
  };

  function fixGrid(s: Song, op: GridFix["op"]): Song {
    const a = s.analysis;
    const i0 = downbeatIndex(a);
    let beats = a.beats;
    let at: number;
    if (op === "halve") {
      beats = a.beats.filter((_, i) => (i - i0) % 2 === 0);
      at = beats.indexOf(a.beats[i0]!);
    } else if (op === "double") {
      beats = a.beats.flatMap((t, i) => (i + 1 < a.beats.length ? [t, Math.round(((t + a.beats[i + 1]!) / 2) * 1e4) / 1e4] : [t]));
      at = i0 * 2;
    } else if (op === "downbeatEarlier") at = Math.max(0, i0 - 1);
    else at = Math.min(a.beats.length - 5, i0 + 1);
    return saveSong({ ...s, analysis: { ...gridFrom(beats, at), gridConfidence: a.gridConfidence, key: a.key } });
  }

  function renderOf(s: Song, request: RenderRequest): Render {
    const r = makeRender(s, request);
    const cached = renders.get(r.id);
    if (cached) return cached;
    renders.set(r.id, r);
    return r;
  }

  /** The engine's clips: the range cut from the render's files, whole samples, one WAV per stem, cached by the request. */
  async function clips(s: Song, body: unknown): Promise<HttpReply> {
    if (!isRecord(body)) return err(400, "The body must be a ClipRequest.");
    const { renderId, startBeat, endBeat, stems } = body;
    const render = typeof renderId === "string" ? renders.get(renderId) : undefined;
    if (!render || !render.files.every((f) => f.file.startsWith(`${s.folder}/`))) return err(404, `No render ${String(renderId)} of ${s.title}.`);
    if (typeof startBeat !== "number" || typeof endBeat !== "number" || !(endBeat > startBeat)) return err(400, "startBeat and endBeat must be numbers, endBeat after startBeat.");
    if (startBeat < render.firstBeat || endBeat > render.firstBeat + render.beats) return err(400, `Beats ${startBeat} to ${endBeat} are outside the render.`);
    if (!Array.isArray(stems) || !stems.length || stems.some((st) => !render.files.some((f) => f.stem === st))) return err(400, "stems must name stems of the render.");
    await sleep(CLIP_MS * Math.min(1, options.latency / 60));
    if (world.clipHold) await world.clipHold;
    if (world.clipFailure) return err(world.clipFailure.status, world.clipFailure.error, world.clipFailure.fix);
    const folder = `${s.folder}/clips/${render.id}-${startBeat}-${endBeat}`;
    const set: ClipSet = { renderId: render.id, startBeat, endBeat, beats: endBeat - startBeat, bpm: render.bpm, files: (stems as StemId[]).map((stem) => ({ stem, file: `${folder}/${stem}.wav` })) };
    return ok(set);
  }

  async function send(s: Song, body: unknown): Promise<HttpReply> {
    const request = validRender(body);
    if (typeof request === "string") return err(400, request);
    const b = body as SendRequest;
    if (!["arrangement", "session"].includes(b.target) || !["afterLast", "bar1", "playhead"].includes(b.start) || !["live", "song"].includes(b.tempo))
      return err(400, "target, start and tempo must be one of their values.");
    const raw: unknown = (body as Record<string, unknown>).range;
    const range = isRecord(raw) && typeof raw.startBeat === "number" && typeof raw.endBeat === "number" && raw.endBeat > raw.startBeat ? { startBeat: raw.startBeat, endBeat: raw.endBeat } : null;
    // null, or left out by an older UI: the whole song.
    if (raw !== null && raw !== undefined && !range) return err(400, "range must be null or { startBeat, endBeat }, endBeat after startBeat.");
    if (range && (range.startBeat < -s.analysis.preBars * 4 || range.endBeat > s.analysis.bars * 4 + 4)) return err(400, `Beats ${range.startBeat} to ${range.endBeat} are outside the song.`);
    if (!connected()) return err(503, "StemistaBridge does not answer on 127.0.0.1:9881.", world.health.bridge.fix ?? "Open Live with StemistaBridge chosen as a Control Surface.");
    if (b.tempo === "song" && Math.abs(b.bpm - s.analysis.bpm) > 0.005) return err(400, `With tempo "song", bpm must be the song's ${s.analysis.bpm}.`);
    if (world.sendHangs) await new Promise(() => {});
    await sleep(SEND_MS * Math.min(1, options.latency / 60));
    if (world.sendFailure) return err(world.sendFailure.status, world.sendFailure.error, world.sendFailure.fix);
    const h = host();
    // The engine's send.start_beat: where the song's bar 1 lands, or with a range where its first beat
    // does (on START itself). The song's clips start the pre-bars earlier, and when that would be before
    // Live's beat 0 the start moves on by whole bars until the pickup fits.
    const firstBeat = -s.analysis.preBars * 4;
    let startBeat = b.start === "bar1" ? 0 : b.start === "afterLast" ? Math.ceil((world.live.lastClipEnd ?? 0) / 4) * 4 : Math.floor(h.ppq / 4) * 4;
    if (!range && startBeat + firstBeat < 0) startBeat += Math.ceil((-firstBeat - startBeat) / 4 - 1e-9) * 4;
    const tracks = request.stems.length + (b.fullMix ? 1 : 0);
    const locators = b.locators && b.target === "arrangement" ? (range ? 1 : Math.ceil(s.analysis.bars / 16)) : 0;
    const result: SendResult = { tracks, clips: tracks, locators, unwarped: 0, startBeat };
    const length = range ? range.endBeat - range.startBeat : s.analysis.bars * 4;
    if (b.target === "arrangement") world.live = { ...world.live, lastClipEnd: Math.max(world.live.lastClipEnd ?? 0, startBeat + length) };
    return ok(result);
  }

  // --- routes ----------------------------------------------------------------------------------------
  async function route(method: EngineMethod, path: string, body: unknown): Promise<HttpReply> {
    const [pathname = "", query = ""] = path.split("?");
    const q = new URLSearchParams(query);
    const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const [root, id, sub] = parts;
    if (method === "GET" && pathname === "/health") return ok(world.health);
    if (method === "GET" && pathname === "/live") return ok(liveState());
    if (pathname === "/settings") {
      if (method === "GET") return ok(world.settings);
      if (method === "PUT") {
        if (!isRecord(body) || !(body.layout === 4 || body.layout === 6) || !(body.quality === "fast" || body.quality === "best") || typeof body.stemsFolder !== "string")
          return err(400, "Settings need layout 4 or 6, quality fast or best, and stemsFolder.");
        world.settings = { layout: body.layout, quality: body.quality, stemsFolder: body.stemsFolder };
        return ok(world.settings);
      }
    }
    if (root === "jobs") {
      if (method === "GET" && !id) return ok({ jobs: world.jobs });
      if (method === "POST" && !id) {
        if (!isRecord(body) || typeof body.text !== "string") return err(400, "The body must be { text, layout, quality }.");
        const layout = body.layout === 6 ? 6 : 4;
        const quality = body.quality === "fast" ? "fast" : "best";
        // As the engine's fake provider: a playlist has three songs, or as many as its id's last "_120" says; the first 50 go in.
        let leftOut = 0;
        const links = linksIn(body.text).flatMap((url) => {
          if (!/[?&]list=/.test(url) || /[?&]v=/.test(url)) return [url];
          const total = Number(/_(\d+)$/.exec(url)?.[1] ?? 3);
          leftOut += Math.max(0, total - 50);
          return Array.from({ length: Math.min(total, 50) }, (_, i) => `https://www.youtube.com/watch?v=pl${hash(url + (i + 1)).toString(36)}`);
        });
        if (!links.length) return err(400, "No YouTube links in the text", "Paste a video or playlist link.");
        const now = Date.now();
        const added: Job[] = links.map((url, i) => ({
          id: `job-${now.toString(36)}-${made++}`,
          url: url.startsWith("http") ? url : `https://${url}`,
          title: null,
          detail: null,
          state: "queued",
          progress: 0,
          position: null,
          error: null,
          songId: null,
          layout,
          quality,
          createdAt: new Date(now + i).toISOString(),
        }));
        world.jobs = [...added, ...world.jobs];
        line.push(...added.map((j) => j.id));
        renumber();
        return ok({ jobs: added.map((a) => world.jobs.find((j) => j.id === a.id)!), leftOut });
      }
      if (method === "POST" && id === "clear-done") {
        world.jobs = world.jobs.filter((j) => j.state !== "ready" && j.state !== "canceled");
        return ok({ jobs: world.jobs });
      }
      const job = world.jobs.find((j) => j.id === id);
      if (!job) return err(404, `No job ${id}.`);
      if (method === "POST" && sub === "retry") {
        if (job.state !== "failed" && job.state !== "canceled") return err(409, "Only a failed or canceled job can be retried.");
        forgiven.add(job.id);
        line.push(...line.splice(line.indexOf(job.id), 1));
        update(job.id, { state: "queued", progress: 0, error: null });
        renumber();
        return ok(world.jobs.find((j) => j.id === job.id));
      }
      if (method === "DELETE" && !sub) {
        world.jobs = world.jobs.filter((j) => j.id !== job.id);
        renumber();
        return ok({ ok: true });
      }
    }
    if (root === "songs") {
      if (method === "GET" && !id) return ok({ songs: world.songs });
      const s = id ? song(id) : undefined;
      if (!s) return err(404, `No song ${id}.`);
      if (method === "GET" && !sub) return ok(s);
      if (method === "PATCH" && sub === "grid") {
        if (!isRecord(body) || !["halve", "double", "downbeatEarlier", "downbeatLater"].includes(body.op as string)) return err(400, "op must be halve, double, downbeatEarlier or downbeatLater.");
        return ok(fixGrid(s, body.op as GridFix["op"]));
      }
      if (method === "PATCH" && sub === "key") {
        if (!isRecord(body) || !(body.key === null || isKey(body.key))) return err(400, "key must be a Key or null.");
        const k = s.analysis.key;
        const result = keyResult(k.detected, { strength: k.strength, alternative: k.alternative ?? undefined, layout: s.layout, disagree: k.votes.filter((v) => v.key.root !== k.detected.root || v.key.mode !== k.detected.mode).map((v) => v.stem) }, body.key);
        return ok(saveSong({ ...s, analysis: { ...s.analysis, key: { ...result, camelot: camelot(result.key) } } }));
      }
      if (method === "POST" && sub === "render") {
        const request = validRender(body);
        if (typeof request === "string") return err(400, request);
        const missing = request.stems.find((st) => !LAYOUTS[s.layout].some((x) => x === st));
        if (missing) return err(400, `${s.title} has no ${missing} stem.`);
        await sleep(RENDER_MS * Math.min(1, options.latency / 60));
        if (world.renderFailure) return err(world.renderFailure.status, world.renderFailure.error, world.renderFailure.fix);
        return ok(renderOf(s, request));
      }
      if (method === "POST" && sub === "send") return send(s, body);
      if (method === "POST" && sub === "clips") return clips(s, body);
      if (method === "GET" && sub === "peaks") {
        const stem = q.get("stem") as StemId | null;
        const points = Math.max(16, Math.min(32768, Number(q.get("points")) || 2048));
        if (!stem || !s.stems.some((f) => f.stem === stem)) return err(400, `${s.title} has no ${stem} stem.`);
        const renderId = q.get("renderId");
        const render = renderId ? renders.get(renderId) : null;
        if (renderId && !render) return err(404, `No render ${renderId}.`);
        const key = `${s.id}/${stem}/${points}/${renderId ?? ""}`;
        if (!peaks.has(key)) peaks.set(key, render ? peaksOfRender(s, render, stem, points) : peaksOf(s, stem, points));
        return ok({ peaks: peaks.get(key) });
      }
    }
    return err(404, `No route ${method} ${pathname}.`);
  }

  return {
    world,
    async handle(method: EngineMethod, path: string, body?: unknown): Promise<HttpReply> {
      await sleep(options.latency);
      if (world.down) return err(world.down.status, world.down.error, world.down.fix);
      return route(method, path, body);
    },
    /** The render a scene starts with already loaded in the player, the same the engine answers. */
    renderFor: (songId: string, request: RenderRequest): Render | null => {
      const s = song(songId);
      return s ? renderOf(s, request) : null;
    },
    setBridge(bridge: BridgeHealth) {
      world.health = { ...world.health, bridge };
    },
    /** Moves the queue one clock tick on, for tests. */
    step,
    dispose() {
      clearInterval(clock);
      timers.forEach(clearTimeout);
      timers.clear();
    },
  };
}

export type MockEngine = ReturnType<typeof createMockEngine>;
