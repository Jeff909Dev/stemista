import type { PluginState, TransportTick } from "@shared/contract";
import type { RenderRequest, Song } from "@shared/engine-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseClipSet,
  parseErrorReply,
  parseHealth,
  parseJob,
  parseJobs, parseJobsAdded,
  parseLiveState,
  parsePeaks,
  parseRender,
  parseSendResult,
  parseSettings,
  parseSong,
  parseSongs,
} from "../../engine/parse";
import { parse, type Parser } from "../../lib/parse";
import { createMockEngine, type MockEngine } from "./engine";
import { createMockPlugin, mockOptionsFromSearch, type MockPlugin } from "./index";
import { buildScene, SCENES } from "./scenes";

const host = () => ({ bpm: 124, sig: [4, 4] as [number, number], playing: true, ppq: 153.6 });
const engines: MockEngine[] = [];
const plugins: MockPlugin[] = [];
afterEach(() => {
  engines.splice(0).forEach((e) => e.dispose());
  plugins.splice(0).forEach((p) => p.dispose());
});

function engineFor(scene: (typeof SCENES)[number] = "ready", speed = 1000) {
  const e = createMockEngine(buildScene(scene).world, host, { speed, hold: false, latency: 0 });
  engines.push(e);
  return e;
}

/** A reply, checked against the shared type's parser: the mock answers what the real engine answers. */
async function call<T>(e: MockEngine, parser: Parser<T>, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const reply = await e.handle(method, path, body);
  expect(reply.status, JSON.stringify(reply.json)).toBe(200);
  const parsed = parse(parser, reply.json);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

async function failure(e: MockEngine, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) {
  const reply = await e.handle(method, path, body);
  const parsed = parse(parseErrorReply, reply.json);
  if (!parsed.ok) throw new Error(parsed.error);
  return { status: reply.status, ...parsed.value };
}

const PRINT: RenderRequest = { bpm: 124, shift: 3, method: "print", formant: true, pitchDrums: false, stems: ["vocals", "drums", "bass", "other"] };

describe("mock engine", () => {
  it("answers health, Live and the settings in their shared types", async () => {
    const e = engineFor();
    expect((await call(e, parseHealth, "GET", "/health")).bridge).toMatchObject({ status: "connected", live: "12.3.2" });
    expect(await call(e, parseLiveState, "GET", "/live")).toMatchObject({ connected: true, tempo: 124, key: { root: 0, mode: "minor" }, scaleMode: true, songTime: 153.6 });
    expect(await call(e, parseSettings, "PUT", "/settings", { layout: 6, quality: "fast", stemsFolder: "~/Music/Stemista" })).toEqual({ layout: 6, quality: "fast", stemsFolder: "~/Music/Stemista" });
    expect((await call(e, parseSettings, "GET", "/settings")).layout).toBe(6);
    expect((await failure(e, "PATCH", "/nowhere")).status).toBe(404);
  });

  it("without the bridge, Live reads as not connected and a send says the fix", async () => {
    const e = engineFor("bridge-missing");
    expect(await call(e, parseLiveState, "GET", "/live")).toMatchObject({ connected: false, tempo: null, key: null });
    const f = await failure(e, "POST", "/songs/song-night-shift/send", { ...PRINT, range: null, target: "arrangement", start: "bar1", tempo: "live", atSelected: true, fullMix: false, locators: false });
    expect(f.status).toBe(503);
    expect(f.fix).toMatch(/Control Surface/);
  });

  it("queues every link of a paste in order, and a text without one is a 400 with the fix", async () => {
    const e = engineFor("first-run");
    const { jobs } = await call(e, parseJobs, "POST", "/jobs", { text: "https://youtu.be/aaa1234567\nhttps://www.youtube.com/watch?v=bbb1234567", layout: 4, quality: "best" });
    expect(jobs.map((j) => [j.state, j.position])).toEqual([
      ["queued", 1],
      ["queued", 2],
    ]);
    // The newest paste first, each in its own order, and worked in the order they came.
    await call(e, parseJobs, "POST", "/jobs", { text: "https://youtu.be/ddd1234567 https://youtu.be/eee1234567", layout: 4, quality: "best" });
    const list = await call(e, parseJobs, "GET", "/jobs");
    expect(list.jobs.map((j) => [/(aaa|bbb|ddd|eee)/.exec(j.url)?.[0], j.position])).toEqual([["ddd", 3], ["eee", 4], ["aaa", 1], ["bbb", 2]]);
    const f = await failure(e, "POST", "/jobs", { text: "hello", layout: 4, quality: "best" });
    expect(f).toMatchObject({ status: 400, error: "No YouTube links in the text" });
    const playlist = await call(e, parseJobs, "POST", "/jobs", { text: "https://www.youtube.com/playlist?list=PLabc", layout: 6, quality: "fast" });
    expect(playlist.jobs).toHaveLength(3);
    const long = await call(e, parseJobsAdded, "POST", "/jobs", { text: "https://www.youtube.com/playlist?list=PLlong_00120", layout: 4, quality: "fast" });
    expect([long.jobs.length, long.leftOut]).toEqual([50, 70]);
  });

  it("moves a job through download, split and analysis to a song, one job at a time", async () => {
    const e = engineFor("first-run", 20);
    await call(e, parseJobs, "POST", "/jobs", { text: "https://youtu.be/aaa1234567 https://youtu.be/ccc1234567", layout: 4, quality: "best" });
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      e.step();
      const { jobs } = await call(e, parseJobs, "GET", "/jobs");
      const first = jobs[0]!;
      if (seen[seen.length - 1] !== first.state) seen.push(first.state);
      expect(jobs.filter((j) => ["downloading", "separating", "analyzing"].includes(j.state)).length).toBeLessThanOrEqual(1);
    }
    expect(seen).toEqual(["downloading", "separating", "analyzing", "ready"]);
    const { jobs } = await call(e, parseJobs, "GET", "/jobs");
    const ready = jobs.find((j) => j.state === "ready")!;
    expect(ready.title).toBeTruthy();
    const song = await call(e, parseSong, "GET", `/songs/${ready.songId}`);
    expect(song.stems.map((s) => s.stem)).toEqual(["vocals", "drums", "bass", "other"]);
    expect(song.analysis.tempoCurve).toHaveLength(song.analysis.bars);
  });

  it("fails an age-restricted link as YouTube does; RETRY queues it and it goes through", async () => {
    const e = engineFor("first-run", 20);
    const { jobs } = await call(e, parseJobs, "POST", "/jobs", { text: "https://youtu.be/ageRestr12", layout: 4, quality: "best" });
    const id = jobs[0]!.id;
    for (let i = 0; i < 4; i++) e.step();
    expect(await call(e, parseJobs, "GET", "/jobs").then((r) => r.jobs[0])).toMatchObject({ state: "failed", error: "This video is age-restricted and YouTube asks to sign in" });
    expect((await call(e, parseJob, "POST", `/jobs/${id}/retry`)).state).toBe("queued");
    for (let i = 0; i < 20; i++) e.step();
    expect((await call(e, parseJobs, "GET", "/jobs")).jobs[0]?.state).toBe("ready");
  });

  it("removes a job, and CLEAR DONE removes the ready ones", async () => {
    const e = engineFor("ready");
    await e.handle("DELETE", "/jobs/job-warehouse");
    expect((await call(e, parseJobs, "GET", "/jobs")).jobs.map((j) => j.id)).not.toContain("job-warehouse");
    const left = await call(e, parseJobs, "POST", "/jobs/clear-done");
    expect(left.jobs.some((j) => j.state === "ready")).toBe(false);
    expect((await call(e, parseSongs, "GET", "/songs")).songs).toHaveLength(1);
  });

  it("fixes the grid: halving halves the tempo, a later downbeat moves bar 1 one beat on", async () => {
    const e = engineFor();
    const before = await call(e, parseSong, "GET", "/songs/song-night-shift");
    const halved = await call(e, parseSong, "PATCH", "/songs/song-night-shift/grid", { op: "halve" });
    expect(halved.analysis.bpm).toBeCloseTo(before.analysis.bpm / 2, 0);
    const e2 = engineFor();
    const later = await call(e2, parseSong, "PATCH", "/songs/song-night-shift/grid", { op: "downbeatLater" });
    expect(later.analysis.firstDownbeatSec).toBeCloseTo(before.analysis.firstDownbeatSec + 60 / before.analysis.bpm, 1);
    expect((await failure(e, "PATCH", "/songs/song-night-shift/grid", { op: "triple" })).status).toBe(400);
  });

  it("sets the key by hand and back to the one found", async () => {
    const e = engineFor();
    const set = await call(e, parseSong, "PATCH", "/songs/song-night-shift/key", { key: { root: 4, mode: "minor" } });
    expect(set.analysis.key).toMatchObject({ key: { root: 4, mode: "minor" }, detected: { root: 9, mode: "minor" }, camelot: "9A", override: { root: 4, mode: "minor" } });
    const back = await call(e, parseSong, "PATCH", "/songs/song-night-shift/key", { key: null });
    expect(back.analysis.key).toMatchObject({ key: { root: 9, mode: "minor" }, camelot: "8A", override: null });
  });

  it("renders every stem from a bar line before the first downbeat, cached by its parameters", async () => {
    const e = engineFor();
    const song: Song = await call(e, parseSong, "GET", "/songs/song-night-shift");
    const r = await call(e, parseRender, "POST", "/songs/song-night-shift/render", PRINT);
    expect(r.files.map((f) => f.stem)).toEqual(PRINT.stems);
    expect(r.firstBeat).toBe(-song.analysis.preBars * 4);
    expect(Number.isInteger(r.firstBeat / 4)).toBe(true);
    expect(r.gridCheck).toMatchObject({ bar: 64 });
    expect(r.gridCheck.maxLockedMs).toBeLessThan(1);
    expect(r.warpMarkers).toBeNull();
    expect((await call(e, parseRender, "POST", "/songs/song-night-shift/render", { ...PRINT })).id).toBe(r.id);
    expect((await call(e, parseRender, "POST", "/songs/song-night-shift/render", { ...PRINT, bpm: 126 })).id).not.toBe(r.id);
    const warp = await call(e, parseRender, "POST", "/songs/song-night-shift/render", { ...PRINT, method: "warp" });
    expect(warp.warpMarkers?.length).toBe(song.analysis.beats.length);
    expect((await failure(e, "POST", "/songs/song-night-shift/render", { ...PRINT, shift: 9 })).status).toBe(400);
    expect((await failure(e, "POST", "/songs/song-night-shift/render", { ...PRINT, stems: ["piano"] })).status).toBe(400);
  });

  it("sends: tracks for the stems and the full mix, locators every 16 bars, or the scene's error", async () => {
    const e = engineFor();
    const send = { ...PRINT, stems: ["vocals", "bass"], range: null, target: "arrangement", start: "afterLast", tempo: "live", atSelected: true, fullMix: true, locators: true };
    expect(await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", send)).toEqual({ tracks: 3, clips: 3, locators: 12, unwarped: 0, startBeat: 512 });
    // START BAR 1: the clips start at Live's beat 0 with the pickup bar, so the song's bar 1 lands on bar 2 (the engine's send.start_beat).
    expect((await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", { ...send, start: "bar1" })).startBeat).toBe(4);
    expect((await failure(e, "POST", "/songs/song-night-shift/send", { ...send, tempo: "song" })).status).toBe(400);
    const bad = engineFor("send-error");
    expect(await failure(bad, "POST", "/songs/song-night-shift/send", send)).toMatchObject({ status: 502, fix: expect.stringMatching(/Arrangement Record/) });
  });

  it("sends a range: its first beat lands on START itself, one locator, and the set's end moves by its length", async () => {
    const e = engineFor();
    const send = { ...PRINT, range: { startBeat: 128, endBeat: 192 }, target: "arrangement", start: "bar1", tempo: "live", atSelected: true, fullMix: true, locators: true };
    expect(await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", send)).toEqual({ tracks: 5, clips: 5, locators: 1, unwarped: 0, startBeat: 0 });
    // AFTER LAST: the set ended at beat 512 (and the first send made it end at 64).
    expect((await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", { ...send, start: "afterLast" })).startBeat).toBe(512);
    expect((await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", { ...send, start: "afterLast" })).startBeat).toBe(576);
    // range: null (or left out, as the engine takes an older UI's send) for the song, else a range inside it.
    expect((await call(e, parseSendResult, "POST", "/songs/song-night-shift/send", { ...send, range: undefined, start: "bar1" })).startBeat).toBe(4);
    expect((await failure(e, "POST", "/songs/song-night-shift/send", { ...send, range: { startBeat: 192, endBeat: 128 } })).status).toBe(400);
    expect((await failure(e, "POST", "/songs/song-night-shift/send", { ...send, range: { startBeat: 0, endBeat: 9999 } })).status).toBe(400);
  });

  it("cuts a loop from a render: one WAV per stem asked, in their order, under the song's clips folder", async () => {
    const e = engineFor();
    const r = await call(e, parseRender, "POST", "/songs/song-night-shift/render", PRINT);
    const set = await call(e, parseClipSet, "POST", "/songs/song-night-shift/clips", { renderId: r.id, startBeat: 128, endBeat: 192, stems: ["bass", "vocals"] });
    expect(set).toMatchObject({ renderId: r.id, startBeat: 128, endBeat: 192, beats: 64, bpm: 124 });
    expect(set.files).toEqual([
      { stem: "bass", file: `/home/producer/Music/Stemista/Night Shift (Extended Mix)/clips/${r.id}-128-192/bass.wav` },
      { stem: "vocals", file: `/home/producer/Music/Stemista/Night Shift (Extended Mix)/clips/${r.id}-128-192/vocals.wav` },
    ]);
    expect((await failure(e, "POST", "/songs/song-night-shift/clips", { renderId: "nope", startBeat: 128, endBeat: 192, stems: ["bass"] })).status).toBe(404);
    expect((await failure(e, "POST", "/songs/song-night-shift/clips", { renderId: r.id, startBeat: 192, endBeat: 128, stems: ["bass"] })).status).toBe(400);
    expect((await failure(e, "POST", "/songs/song-night-shift/clips", { renderId: r.id, startBeat: 128, endBeat: 99999, stems: ["bass"] })).status).toBe(400);
    expect((await failure(e, "POST", "/songs/song-night-shift/clips", { renderId: r.id, startBeat: 128, endBeat: 192, stems: ["piano"] })).status).toBe(400);
  });

  it("gives a render's peaks on its straight grid, and the drums nothing in FREE bars", async () => {
    const e = engineFor("free-tempo");
    const song = await call(e, parseSong, "GET", "/songs/song-fools-paradise");
    expect(song.analysis.freeBars).toEqual([
      [1, 21],
      [194, 220],
    ]);
    const r = await call(e, parseRender, "POST", "/songs/song-fools-paradise/render", PRINT);
    const { peaks } = await call(e, parsePeaks, "GET", `/songs/song-fools-paradise/peaks?stem=drums&points=4096&renderId=${r.id}`);
    expect(peaks).toHaveLength(4096);
    const at = (beat: number) => peaks[Math.floor(((beat - r.firstBeat) / r.beats) * peaks.length)]!;
    const loudest = (from: number, to: number) => Math.max(...Array.from({ length: 40 }, (_, k) => at(from + ((to - from) * k) / 40)));
    expect(loudest(40, 44)).toBeLessThan(0.05);
    expect(loudest(100, 104)).toBeGreaterThan(0.5);
    expect((await failure(e, "GET", "/songs/song-fools-paradise/peaks?stem=drums&points=64&renderId=nope")).status).toBe(404);
  });

  it("gives the lanes their peaks, 0..1, quiet before the first downbeat", async () => {
    const e = engineFor();
    const { peaks } = await call(e, parsePeaks, "GET", "/songs/song-night-shift/peaks?stem=drums&points=2048");
    expect(peaks).toHaveLength(2048);
    expect(Math.min(...peaks)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(1);
    expect((await failure(e, "GET", "/songs/song-night-shift/peaks?stem=piano&points=64")).status).toBe(400);
  });

  it("every scene builds, with songs whose analysis parses", () => {
    for (const name of SCENES) {
      const scene = buildScene(name);
      for (const song of scene.world.songs) expect(parse(parseSong, song).ok).toBe(true);
    }
  });
});

describe("mock plugin", () => {
  function pluginFor(scene: (typeof SCENES)[number]) {
    const p = createMockPlugin({ scene, latency: 0, tickMs: 0 });
    plugins.push(p);
    const ticks: TransportTick[] = [];
    const states: PluginState[] = [];
    p.on("transport", (t) => ticks.push(t));
    p.on("state", (s) => states.push(s));
    return { p, ticks, states, last: () => ticks[ticks.length - 1]! };
  }

  it("reads its options from the query", () => {
    expect(mockOptionsFromSearch("?scene=failed&freeze=1&latency=0")).toMatchObject({ scene: "failed", freeze: true, hold: true, latency: 0 });
    expect(mockOptionsFromSearch("?scene=nope").scene).toBe("ready");
  });

  it("answers ui.ready with the whole state and the Live set's saved options", async () => {
    const { p, states } = pluginFor("ready");
    expect(await p.send({ type: "ui.ready" })).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(states[0]?.savedUi).toMatchObject({ v: 1, options: { songId: "song-night-shift", loop: true, loopRegion: { startBeat: 128, endBeat: 192 } } });
  });

  it("passes engine commands to the mock engine with their HTTP status", async () => {
    const { p } = pluginFor("ready");
    const r = await p.send({ type: "engine", method: "GET", path: "/health" });
    expect(r).toMatchObject({ ok: true, status: 200 });
  });

  it("the ready scene plays bars 33 to 48 looped, the playhead 40 % in", () => {
    const { p, last } = pluginFor("ready");
    p.advance(0);
    expect(last()).toMatchObject({ bpm: 124, ppq: 153.6, playing: true, source: "host" });
    expect(last().songBeat).toBeCloseTo(153.6, 6);
    expect(p.inspect().state.player).toMatchObject({ status: "playing", loop: { startBeat: 128, endBeat: 192 } });
  });

  it("loads, arms on the next bar, plays and wraps in the loop as launch.json says", async () => {
    const { p, last } = pluginFor("first-run");
    p.setHost({ playing: true, ppq: 0.5 });
    expect(await p.send({ type: "stems.play", fromBeat: 0, launch: "bar" })).toMatchObject({ ok: false });
    const load = p.send({ type: "stems.load", songId: "s", renderId: "r1", bpm: 124, firstBeat: -4, files: [{ stem: "vocals", file: "/v.wav" }] });
    expect(p.inspect().state.player).toMatchObject({ loading: true, status: "stopped" });
    expect(await load).toEqual({ ok: true });
    expect(p.inspect().state.player?.loading).toBe(false);
    await p.send({ type: "stems.loop", loop: { startBeat: 0, endBeat: 8 } });
    await p.send({ type: "stems.play", fromBeat: 0, launch: "bar" });
    expect(p.inspect().state.player?.status).toBe("armed");
    p.advance(0);
    expect(last().songBeat).toBeNull();
    p.advance((3.5 * 60_000) / 124);
    expect(p.inspect().state.player?.status).toBe("playing");
    expect(last().songBeat).toBeCloseTo(0, 6);
    p.advance((9 * 60_000) / 124);
    expect(last().songBeat).toBeCloseTo(1, 6);
    await p.send({ type: "stems.stop" });
    p.advance(10);
    expect(last().songBeat).toBeNull();
  });

  it("plays the previous render on through a load, and an armed start lets it go on until its boundary", async () => {
    const { p, last } = pluginFor("ready");
    p.advance(0);
    const load = p.send({ type: "stems.load", songId: "song-night-shift", renderId: "next", bpm: 126, firstBeat: -4, files: [{ stem: "vocals", file: "/v.wav" }] });
    expect(p.inspect().state.player).toMatchObject({ renderId: "next", loading: true, status: "playing" });
    p.advance(0);
    expect(last().songBeat).toBeCloseTo(153.6, 6);
    await p.send({ type: "stems.play", fromBeat: 0, launch: "bar" });
    expect(p.inspect().state.player?.status).toBe("armed");
    p.advance(0);
    expect(last().songBeat).toBeCloseTo(153.6, 6);
    // A later load takes its place: the first one says so.
    const later = p.send({ type: "stems.load", songId: "song-night-shift", renderId: "last", bpm: 127, firstBeat: -4, files: [{ stem: "vocals", file: "/v.wav" }] });
    expect([await load, await later]).toEqual([{ ok: false, error: "A later stems.load replaced this one" }, { ok: true }]);
  });

  it("with Live stopped, plays on its own clock, and re-arms on Live's next bar when Live starts", async () => {
    const { p, last } = pluginFor("first-run");
    await p.send({ type: "stems.load", songId: "s", renderId: "r1", bpm: 124, firstBeat: 0, files: [{ stem: "bass", file: "/b.wav" }] });
    await p.send({ type: "stems.play", fromBeat: 16, launch: "now" });
    p.advance(1000);
    expect(last()).toMatchObject({ source: "internal", playing: true });
    expect(last().songBeat).toBeCloseTo(16 + 124 / 60, 6);
    p.setHost({ playing: true, ppq: 1 });
    expect(p.inspect().state.player?.status).toBe("armed");
  });

  it("keeps mutes and solos per stem through loads, a stem the next render lacks included", async () => {
    const { p } = pluginFor("first-run");
    const files = [{ stem: "vocals" as const, file: "/v.wav" }, { stem: "drums" as const, file: "/d.wav" }];
    await p.send({ type: "stems.load", songId: "s", renderId: "r1", bpm: 124, firstBeat: 0, files });
    await p.send({ type: "stems.mix", stem: "vocals", mute: true });
    await p.send({ type: "stems.mix", stem: "drums", solo: true });
    expect(p.inspect().state.player?.mix).toEqual({ vocals: { mute: true, solo: false, gainDb: 0 }, drums: { mute: false, solo: true, gainDb: 0 } });
    await p.send({ type: "stems.load", songId: "s", renderId: "r2", bpm: 126, firstBeat: 0, files });
    expect(p.inspect().state.player?.mix.vocals?.mute).toBe(true);
    await p.send({ type: "stems.load", songId: "s", renderId: "r3", bpm: 126, firstBeat: 0, files: files.slice(0, 1) });
    expect(p.inspect().state.player?.mix.drums?.solo).toBe(true);
  });

  it("FOLLOW LIVE: Live's start plays the start mark's beat of the bar at once, Live's stop stops; follow is kept through loads", async () => {
    const { p, last } = pluginFor("first-run");
    await p.send({ type: "stems.follow", follow: { fromBeat: 128 } });
    await p.send({ type: "stems.load", songId: "s", renderId: "r1", bpm: 124, firstBeat: -4, files: [{ stem: "bass", file: "/b.wav" }] });
    expect(p.inspect().state.player).toMatchObject({ follow: { fromBeat: 128 }, status: "stopped" });
    // Live starts 1.5 beats into bar 17 (ppq 65.5): song beat 129.5 sounds at once, no launch quantize.
    p.setHost({ playing: true, ppq: 65.5 });
    expect(p.inspect().state.player?.status).toBe("playing");
    p.advance(0);
    expect(last().songBeat).toBeCloseTo(129.5, 6);
    p.advance((2 * 60_000) / 124);
    expect(last().songBeat).toBeCloseTo(131.5, 6);
    p.setHost({ playing: false });
    expect(p.inspect().state.player?.status).toBe("stopped");
    p.advance(10);
    expect(last().songBeat).toBeNull();
    // From a bar line inside a loop, with what played before overridden.
    await p.send({ type: "stems.loop", loop: { startBeat: 128, endBeat: 192 } });
    await p.send({ type: "stems.follow", follow: { fromBeat: 190 } });
    await p.send({ type: "stems.load", songId: "s", renderId: "r2", bpm: 124, firstBeat: -4, files: [{ stem: "bass", file: "/b.wav" }] });
    expect(p.inspect().state.player?.follow).toEqual({ fromBeat: 190 });
    p.setHost({ playing: true, ppq: 70 });
    p.advance(0);
    expect(last().songBeat).toBeCloseTo(128, 6);
    // Live's loop brace jumps back before where it started: the earlier bars play, no silence (190 - 8 + 2).
    p.setHost({ ppq: 62 });
    p.advance(0);
    expect(last().songBeat).toBeCloseTo(184, 6);
    // Off: Live's start re-arms on the next bar again, and its stop leaves the stems to the plugin's clock.
    p.setHost({ playing: false });
    await p.send({ type: "stems.follow", follow: null });
    await p.send({ type: "stems.play", fromBeat: 0, launch: "now" });
    p.setHost({ playing: true, ppq: 1 });
    expect(p.inspect().state.player).toMatchObject({ follow: null, status: "armed" });
  });

  it("follows Live's tempo with varispeed until the render matches it", async () => {
    const { p } = pluginFor("first-run");
    await p.send({ type: "stems.load", songId: "s", renderId: "r1", bpm: 124, firstBeat: 0, files: [{ stem: "bass", file: "/b.wav" }] });
    p.setHost({ bpm: 128 });
    p.advance(0);
    expect(p.inspect().state.player?.speed).toBeCloseTo(128 / 124, 4);
  });

  it("keeps what it is told: the saved options, the drag strip, drags and reveals", async () => {
    const { p } = pluginFor("first-run");
    await p.send({ type: "state.save", ui: { v: 1, options: {} } });
    await p.send({ type: "drag.set", items: [{ id: "vocals", file: "/v.wav", label: "VOCALS · X" }] });
    await p.send({ type: "drag.start", files: ["/v.wav"] });
    await p.send({ type: "reveal", file: "/Music" });
    expect(p.inspect()).toMatchObject({ state: { savedUi: { v: 1 } }, dragItems: [{ id: "vocals" }], drags: [["/v.wav"]], revealed: ["/Music"] });
  });
});
