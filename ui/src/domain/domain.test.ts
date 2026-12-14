import type { Key, LiveState, Song } from "@shared/engine-api";
import { describe, expect, it } from "vitest";
import { fmtBpm, fmtDrift, fmtDuration, fmtMs, fmtPercent, fmtPosition, folderOf, homePath, shortUrl } from "./format";
import { barOfBeat, makeBeatToSec } from "./grid";
import { ALL_KEYS, camelot, clampShift, keyLabel, scaleOf, shiftLabel, transpose } from "./keys";
import { liveKey, planKey, playbackRender, renderKey, sendRequest, sendStems, stemPitched, stretchPercent, targetBpm } from "./lock";
import { DEFAULT_OPTIONS, flip, parseSavedUi, savedUiOf } from "./options";
import { charsIn, dragWordings, fitWords, sendWordings, type SendWords } from "./send-words";
import { barProgress, fmtProgress, foldPaste, isActive, isDone, jobTitle, linksIn, overallProgress, stagesOf, stateWord } from "./queue";
import { tempoMap } from "./tempo-map";

const A_MIN: Key = { root: 9, mode: "minor" };
const C_MIN: Key = { root: 0, mode: "minor" };
const live = (over: Partial<LiveState> = {}): LiveState => ({
  connected: true,
  tempo: 124,
  sig: [4, 4],
  playing: true,
  songTime: 0,
  key: C_MIN,
  scaleMode: true,
  lastClipEnd: null,
  ...over,
});

describe("keys", () => {
  it("labels and codes every key once", () => {
    expect(new Set(ALL_KEYS.map(keyLabel)).size).toBe(24);
    expect(new Set(ALL_KEYS.map(camelot)).size).toBe(24);
  });
  it("transposes keeping the mode, wrapping round the octave", () => {
    expect(transpose(A_MIN, 3)).toEqual(C_MIN);
    expect(transpose({ root: 1, mode: "major" }, -3)).toEqual({ root: 10, mode: "major" });
  });
  it("writes a shift with a true minus sign", () => {
    expect([shiftLabel(3), shiftLabel(-2), shiftLabel(0)]).toEqual(["+3 st", "−2 st", "0 st"]);
  });
  it("keeps SHIFT in −6..+6", () => {
    expect([clampShift(9), clampShift(-7), clampShift(2.4)]).toEqual([6, -6, 2]);
  });
  it("gives a minor key its natural minor scale", () => {
    expect(scaleOf(A_MIN).sort((a, b) => a - b)).toEqual([0, 2, 4, 5, 7, 9, 11]);
  });
});

describe("key lock", () => {
  const options = { keyTarget: "live" as const, manualKey: null, shift: null };
  it("aims at Live's Scale when the bridge reports it, by the key match", () => {
    expect(planKey(A_MIN, options, live())).toMatchObject({ from: "live", target: C_MIN, auto: 3, shift: 3, result: C_MIN, overridden: false });
  });
  it("without Live's key takes the producer's pick, else the song's own", () => {
    const off = live({ scaleMode: false });
    expect(liveKey(off)).toBeNull();
    expect(planKey(A_MIN, { ...options, manualKey: { root: 2, mode: "minor" } }, off)).toMatchObject({ from: "manual", shift: 5 });
    expect(planKey(A_MIN, options, null)).toMatchObject({ from: "original", shift: 0, result: A_MIN });
  });
  it("ORIGINAL keeps the song's key; SHIFT overrides either", () => {
    expect(planKey(A_MIN, { ...options, keyTarget: "original" }, live())).toMatchObject({ from: "original", shift: 0 });
    expect(planKey(A_MIN, { ...options, shift: -2 }, live())).toMatchObject({ shift: -2, auto: 3, overridden: true, result: { root: 7, mode: "minor" } });
  });
  it("DRUMS move only with PITCH DRUMS", () => {
    expect([stemPitched("drums", false), stemPitched("drums", true), stemPitched("bass", false)]).toEqual([false, true, true]);
  });
});

const song = {
  id: "s1",
  stems: [
    { stem: "vocals", file: "/a/vocals.wav" },
    { stem: "drums", file: "/a/drums.wav" },
    { stem: "bass", file: "/a/bass.wav" },
    { stem: "other", file: "/a/other.wav" },
  ],
  analysis: { bpm: 123.62, firstDownbeatSec: 0.5, beats: [0.5, 1.0, 1.5] },
} as unknown as Song;

describe("tempo lock and requests", () => {
  it("renders at Live's tempo to 0.01, or the song's", () => {
    expect(targetBpm("live", 124.0049, song)).toBe(124);
    expect(targetBpm("live", null, song)).toBeNull();
    expect(targetBpm("song", 124, song)).toBe(123.62);
    expect(fmtPercent(stretchPercent(124, 123.62))).toBe("+0.31 %");
  });
  it("plays every stem printed, and sends only the stems the LED keeps on", () => {
    const plan = planKey(A_MIN, { keyTarget: "live", manualKey: null, shift: null }, live());
    const render = playbackRender(song, 124, plan, { formant: true, pitchDrums: false });
    expect(render).toEqual({ bpm: 124, shift: 3, method: "print", formant: true, pitchDrums: false, stems: ["vocals", "drums", "bass", "other"] });
    const options = { ...DEFAULT_OPTIONS, method: "warp" as const, sendOff: ["drums" as const], target: "session" as const };
    expect(sendStems(song, options.sendOff)).toEqual(["vocals", "bass", "other"]);
    expect(sendRequest(song, 124, plan, options, null)).toMatchObject({ method: "warp", stems: ["vocals", "bass", "other"], range: null, target: "session", tempo: "live", atSelected: true });
    expect(sendRequest(song, 124, plan, options, { startBeat: 128, endBeat: 192 }).range).toEqual({ startBeat: 128, endBeat: 192 });
  });
  it("names a render by the song's grid too, so a grid fix renders again", () => {
    const plan = planKey(A_MIN, { keyTarget: "original", manualKey: null, shift: null }, null);
    const request = playbackRender(song, 124, plan, { formant: true, pitchDrums: false });
    const moved = { ...song, analysis: { ...song.analysis, firstDownbeatSec: 1.0 } } as Song;
    expect(renderKey(song, request)).toBe(renderKey(song, { ...request }));
    expect(renderKey(moved, request)).not.toBe(renderKey(song, request));
  });
});

describe("format", () => {
  it("reads tempos, lengths and Live's position", () => {
    expect([fmtBpm(124), fmtDuration(372), fmtDuration(3723), fmtDrift(0.41)]).toEqual(["124.00", "6:12", "1:02:03", "±0.41"]);
    expect(fmtPosition(153.6, [4, 4])).toBe("39.2.3");
    expect(fmtPosition(0, [4, 4])).toBe("1.1.1");
    expect(fmtPosition(-1, [4, 4])).toBe("1.1.1");
    expect(fmtPosition(7.5, [6, 8])).toBe("3.4.1");
  });
  it("writes errors in ms", () => {
    expect([fmtMs(38.2, true), fmtMs(0.6), fmtMs(-4, true), fmtMs(0)]).toEqual(["+38 ms", "0.6 ms", "−4.0 ms", "0.0 ms"]);
  });
  it("shortens a link as the queue shows it", () => {
    expect(shortUrl("https://www.youtube.com/watch?v=Qx7abcdf2")).toBe("youtube.com/watch?v=Qx7…f2");
    expect(shortUrl("https://youtu.be/b2Labcd9k")).toBe("youtu.be/b2L…9k");
    expect(shortUrl("https://music.youtube.com/watch?list=x&v=Zz1abcde")).toBe("music.youtube.com/watch?v=Zz1…de");
  });
  it("writes the home folder as ~", () => {
    expect(homePath("/home/producer/Music/Stemista/Night Shift")).toBe("~/Music/Stemista/Night Shift");
    expect(homePath(["", "Users", "producer", "Music"].join("/"))).toBe("~/Music");
    expect(folderOf("/a/b/c.wav")).toBe("/a/b");
    expect(homePath("C:\\Users\\Ana López\\Music\\Stemista")).toBe("~\\Music\\Stemista");
    expect(homePath("D:\\Stems\\Night Shift")).toBe("D:\\Stems\\Night Shift");
    expect(folderOf("C:\\Users\\Ana López\\Music\\Stemista\\Night Shift\\drums.wav")).toBe("C:\\Users\\Ana López\\Music\\Stemista\\Night Shift");
  });
});

describe("queue", () => {
  const job = { state: "separating" as const, progress: 0.7, position: null, title: null, url: "https://youtu.be/b2Labcd9k" };
  it("fills a running row by stage", () => {
    expect(fmtProgress(overallProgress(job))).toBe("62 %");
    expect(stagesOf(job).map((s) => s.phase)).toEqual(["done", "now", "next"]);
    expect(stateWord(job)).toBe("62 %");
    expect(stateWord({ ...job, state: "queued", position: 2 })).toBe("QUEUED #2");
  });
  it("fills the bar with a model download's own progress while it lasts, not a frozen 20 %", () => {
    const first = { state: "separating" as const, progress: 0, detail: { label: "MODEL 577 / 913 MB", progress: 0.632 } };
    expect(fmtProgress(overallProgress(first))).toBe("20 %");
    expect(barProgress(first)).toBe(0.632);
    expect(barProgress({ ...first, detail: null })).toBeCloseTo(0.2);
    expect(stateWord({ ...first, position: null })).toBe("63 %");
  });
  it("names a row by its title, else its link", () => {
    expect(jobTitle(job)).toBe("youtu.be/b2L…9k");
    expect(jobTitle({ ...job, title: "Night Shift" })).toBe("Night Shift");
  });
  it("knows what CLEAR DONE removes and what keeps the poll fast", () => {
    expect([isDone({ state: "ready" }), isDone({ state: "failed" }), isActive({ state: "queued" }), isActive({ state: "failed" })]).toEqual([true, false, true, false]);
  });
  it("folds a multi-line paste into one line and finds its links", () => {
    const text = "https://youtu.be/aaa\nhttps://www.youtube.com/watch?v=bbb  hello\r\nmusic.youtube.com/watch?v=c";
    expect(foldPaste(text)).toBe("https://youtu.be/aaa https://www.youtube.com/watch?v=bbb hello music.youtube.com/watch?v=c");
    expect(linksIn(text)).toHaveLength(3);
  });
});

describe("grid", () => {
  const analysis = { bpm: 120, firstDownbeatSec: 1, beats: [0.5, 1, 1.5, 2, 2.5] };
  it("finds song beats in the source, carrying the intervals on past the ends", () => {
    const at = makeBeatToSec(analysis);
    expect([at(0), at(1.5), at(-1), at(-2), at(5)]).toEqual([1, 1.75, 0.5, 0, 3.5]);
  });
  it("knows the bar a beat is in", () => {
    expect([barOfBeat(128), barOfBeat(0), barOfBeat(-1)]).toEqual([33, 1, 0]);
  });
});

describe("tempo map", () => {
  const curve = Array.from({ length: 192 }, (_, i) => ({ bar: i + 1, bpm: 123.62 + 0.3 * Math.sin(i / 20) }));
  it("frames the curve and the locked line, with three grid lines", () => {
    const map = tempoMap(curve, 192, 124);
    expect(map.top).toBeGreaterThan(124);
    expect(map.bottom).toBeLessThan(123.32);
    expect(map.ticks.length).toBeGreaterThanOrEqual(2);
    expect(map.ticks.length).toBeLessThanOrEqual(3);
    expect(map.lock.pinned).toBeNull();
    expect(map.xLabels).toEqual([1, 49, 97, 145, 192]);
    expect(map.path.startsWith("M0.0 ")).toBe(true);
  });
  it("pins a target far off the curve to the edge", () => {
    expect(tempoMap(curve, 192, 128).lock).toEqual({ y: 1.5, pinned: "top" });
    expect(tempoMap(curve, 192, 100).lock).toEqual({ y: 98.5, pinned: "bottom" });
  });
});

describe("saved options", () => {
  it("come back as they were saved", () => {
    const options = { ...DEFAULT_OPTIONS, songId: "x", loop: true, loopRegion: { startBeat: 128, endBeat: 192 }, view: { startBeat: 120, beats: 32 }, mute: ["bass" as const], manualKey: C_MIN, shift: -2, sendRange: "loop" as const, followHost: false };
    expect(parseSavedUi(JSON.parse(JSON.stringify(savedUiOf(options))))).toEqual(options);
  });
  it("take their defaults field by field, and nothing from another version", () => {
    expect(parseSavedUi({ v: 1, options: { loop: "yes", viewBar: 33, view: { startBeat: 0, beats: -4 }, loopRegion: { startBeat: 8, endBeat: 4 }, sendOff: ["drums", "kazoo"], shift: 9, sendRange: "bars", followHost: 1 } })).toEqual({ ...DEFAULT_OPTIONS, sendOff: ["drums"] });
    // A set saved before SEND SONG / LOOP and FOLLOW LIVE existed: the song, and Live's play drives the stems.
    expect(parseSavedUi({ v: 1, options: {} })).toMatchObject({ sendRange: "song", followHost: true });
    expect(parseSavedUi({ v: 2, options: {} })).toBeNull();
    expect(parseSavedUi(null)).toBeNull();
  });
  it("flip a stem in and out of a list in lane order", () => {
    expect(flip(["bass"], "vocals")).toEqual(["vocals", "bass"]);
    expect(flip(["vocals", "bass"], "vocals")).toEqual(["bass"]);
  });
});

describe("the send bar's words", () => {
  const LOOP = { startBeat: 128, endBeat: 192 };
  const words = (over: Partial<SendWords>): SendWords => ({ stems: 4, range: null, loopMissing: false, target: "arrangement", start: "bar1", ...over });
  it("say what SEND TO LIVE makes, shortening words (never cutting them) to fit", () => {
    expect(sendWordings(words({}))[0]).toBe("4 STEMS · ARRANGEMENT · BAR 1");
    expect(sendWordings(words({ range: LOOP }))).toEqual(["4 STEMS · BARS 33–48 · ARRANGEMENT · BAR 1", "4 STEMS · BARS 33–48 · ARR · BAR 1", "4 STEMS·BARS 33–48·ARR·BAR 1"]);
    expect(sendWordings(words({ start: "afterLast" }))).toEqual(["4 STEMS · ARRANGEMENT · AFTER LAST CLIP", "4 STEMS · ARRANGEMENT · AFTER LAST", "4 STEMS · ARR · AFTER LAST", "4 STEMS·ARR·AFTER LAST"]);
    expect(sendWordings(words({ range: LOOP, target: "session" }))).toEqual(["4 STEMS · BARS 33–48 · SESSION · NEW SCENE", "4 STEMS · BARS 33–48 · NEW SCENE", "4 STEMS·BARS 33–48·NEW SCENE"]);
    expect(sendWordings(words({ loopMissing: true, stems: 1 }))[0]).toBe("1 STEM · SONG, NO LOOP · ARRANGEMENT · BAR 1");
    expect(fitWords(["a long one", "short"], 5)).toBe("short");
    expect(fitWords(["a long one", "still long"], 5)).toBe("still long");
    expect(charsIn(316)).toBe(41);
  });
  it("fit SEND TO LIVE (340 px less 12 each side, 41 characters) in every common case without the tight separators", () => {
    for (const start of ["afterLast", "bar1", "playhead"] as const)
      for (const target of ["arrangement", "session"] as const)
        for (const range of [null, LOOP, { startBeat: 528, endBeat: 592 }]) {
          const chosen = fitWords(sendWordings(words({ start, target, range })), charsIn(340 - 24));
          expect(chosen.length).toBeLessThanOrEqual(41);
          expect(chosen).toMatch(/ · /);
        }
  });
  it("say what DRAG drags: how many WAVs and how long", () => {
    expect(dragWordings(4, null, false)[0]).toBe("4 WAV · SONG");
    expect(dragWordings(4, null, false, 192)[0]).toBe("4 WAV · 192 BARS");
    expect(dragWordings(4, null, true, 192)[0]).toBe("4 WAV · SONG, NO LOOP");
    expect(dragWordings(3, LOOP, false)[0]).toBe("3 WAV · 16 BARS");
    expect(dragWordings(4, { startBeat: 130, endBeat: 137 }, false)[0]).toBe("4 WAV · 7 BEATS");
    expect(dragWordings(4, null, true)).toEqual(["4 WAV · SONG, NO LOOP", "4 WAV·SONG, NO LOOP"]);
    expect(fitWords(dragWordings(4, null, true), charsIn(208 - 44))).toBe("4 WAV · SONG, NO LOOP");
  });
});
