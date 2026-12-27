import type { Key, LiveState, Song } from "@shared/engine-api";
import { describe, expect, it } from "vitest";
import { fmtBpm, fmtDrift, fmtDuration, fmtMs, fmtPercent, fmtPosition, folderOf, homePath, sentence, shortUrl } from "./format";
import { barOfBeat, makeBeatToSec } from "./grid";
import { ALL_KEYS, camelot, clampShift, keyLabel, scaleOf, shiftLabel, transpose } from "./keys";
import { liveKey, planKey, playbackRender, renderKey, sendRequest, sendStems, stemPitched, stretchPercent, targetBpm } from "./lock";
import { DEFAULT_OPTIONS, flip, keepSong, KEPT_MAX, parseSavedUi, savedUiOf, type Kept } from "./options";
import { dragSummary, sendSummary, type SendWords } from "./send-words";
import { matches } from "./song-search";
import { barProgress, fmtProgress, foldPaste, isActive, isDone, jobTitle, linksIn, overallProgress, shortReason, stagesOf, stateWord } from "./queue";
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
  it("PICK plays in the producer's key even while Live has one", () => {
    const manualKey: Key = { root: 2, mode: "minor" };
    expect(planKey(A_MIN, { ...options, manualKey }, live())).toMatchObject({ from: "live", target: C_MIN });
    expect(planKey(A_MIN, { ...options, keyTarget: "pick", manualKey }, live())).toMatchObject({ from: "manual", target: manualKey, shift: 5 });
  });
  it("SONG keeps the song's key; SHIFT overrides either", () => {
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
    expect(shortUrl("https://www.youtube.com/watch?v=Qx7abcdf2")).toBe("youtu.be/Qx7…f2");
    expect(shortUrl("https://youtu.be/b2Labcd9k")).toBe("youtu.be/b2L…9k");
    expect(shortUrl("https://music.youtube.com/watch?list=x&v=Zz1abcde")).toBe("youtu.be/Zz1…de");
    expect(shortUrl("https://www.youtube.com/shorts/Zt0shortz9")).toBe("youtu.be/Zt0…z9");
    expect(shortUrl("https://example.com/a")).toBe("example.com/a");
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
    const options = { ...DEFAULT_OPTIONS, songId: "x", loop: true, loopRegion: { startBeat: 128, endBeat: 192 }, view: { startBeat: 120, beats: 32 }, mute: ["bass" as const], manualKey: C_MIN, shift: -2, sendRange: "loop" as const, followHost: false, keyTarget: "pick" as const, kept: { y: { loop: true, loopRegion: { startBeat: 0, endBeat: 16 }, sendRange: "song" as const, view: null, shift: 2, cueBeat: 8 } } };
    expect(parseSavedUi(JSON.parse(JSON.stringify(savedUiOf(options))))).toEqual(options);
  });
  it("take their defaults field by field, and nothing from another version", () => {
    expect(parseSavedUi({ v: 1, options: { loop: "yes", viewBar: 33, view: { startBeat: 0, beats: -4 }, loopRegion: { startBeat: 8, endBeat: 4 }, sendOff: ["drums", "kazoo"], shift: 9, sendRange: "bars", followHost: 1 } })).toEqual({ ...DEFAULT_OPTIONS, sendOff: ["drums"] });
    // A set saved before SEND SONG / LOOP and FOLLOW LIVE existed: the song, and Live's play drives the stems.
    expect(parseSavedUi({ v: 1, options: {} })).toMatchObject({ sendRange: "song", followHost: true });
    expect(parseSavedUi({ v: 2, options: {} })).toBeNull();
    expect(parseSavedUi(null)).toBeNull();
  });
  it("keep each song as it was left, the oldest first out, and drop what is malformed", () => {
    const left = (shift: number): Kept => ({ loop: false, loopRegion: null, sendRange: "song", view: null, shift, cueBeat: null });
    const two = keepSong(keepSong({}, "a", left(1)), "b", left(2));
    expect(Object.keys(keepSong(two, "a", left(3)))).toEqual(["b", "a"]);
    expect(keepSong(two, "a", left(3)).a?.shift).toBe(3);
    let many: Record<string, Kept> = {};
    for (let i = 0; i <= KEPT_MAX; i++) many = keepSong(many, `s${i}`, left(0));
    expect([Object.keys(many).length, "s0" in many, `s${KEPT_MAX}` in many]).toEqual([KEPT_MAX, false, true]);
    expect(parseSavedUi({ v: 1, options: { kept: { a: { loop: "on", loopRegion: { startBeat: 4, endBeat: 0 }, view: 3, shift: 40, cueBeat: "x" }, b: null } } })?.kept).toEqual({ a: { loop: false, loopRegion: null, sendRange: "song", view: null, shift: null, cueBeat: null } });
    // A set saved before each song kept its SEND: what its loop says, as then.
    expect(parseSavedUi({ v: 1, options: { kept: { a: { loop: true } } } })?.kept.a?.sendRange).toBe("loop");
  });
  it("flip a stem in and out of a list in lane order", () => {
    expect(flip(["bass"], "vocals")).toEqual(["vocals", "bass"]);
    expect(flip(["vocals", "bass"], "vocals")).toEqual(["bass"]);
  });
});

describe("what the ways out say they will do", () => {
  const LOOP = { startBeat: 128, endBeat: 192 };
  const words = (over: Partial<SendWords>): SendWords => ({ tracks: 5, range: null, target: "arrangement", start: "bar1", ...over });
  it("SEND TO LIVE: the tracks it makes, of which bars, and where", () => {
    expect(sendSummary(words({}))).toBe("5 TRACKS · ARRANGEMENT · BAR 1");
    expect(sendSummary(words({ range: LOOP, start: "afterLast" }))).toBe("5 TRACKS · BARS 33–48 · ARRANGEMENT · AFTER LAST CLIP");
    expect(sendSummary(words({ range: LOOP, target: "session" }))).toBe("5 TRACKS · BARS 33–48 · SESSION · NEW SCENE");
    expect(sendSummary(words({ tracks: 1, start: "playhead" }))).toBe("1 TRACK · ARRANGEMENT · PLAYHEAD");
  });
  it("DRAG: how many WAVs and how long", () => {
    expect(dragSummary(4, null, 192)).toBe("4 WAV · 192 BARS");
    expect(dragSummary(3, LOOP, 192)).toBe("3 WAV · 16 BARS");
    expect(dragSummary(4, { startBeat: 130, endBeat: 137 }, 192)).toBe("4 WAV · 7 BEATS");
  });
});

describe("the songs list's search", () => {
  const song = { title: "Canción de Noche (Extended)", analysis: { bpm: 123.62, key: { key: A_MIN } } } as unknown as Song;
  it("finds a song by words of its title, its key, its Camelot code or its tempo, accents and case aside", () => {
    for (const q of ["", "cancion", "NOCHE ext", "a min", "8a", "123", "noche 8A 123.6"]) expect(matches(q, song), q).toBe(true);
    for (const q of ["dia", "c min", "noche 5a", "a maj"]) expect(matches(q, song), q).toBe(false);
  });
  it("takes a Camelot code whole, a sharp key as it is typed, and a key's words when the title holds them", () => {
    const of = (title: string, key: Key) => ({ title, analysis: { bpm: 124, key: { key } } }) as unknown as Song;
    // 11A is F# MIN: "1a" is another key.
    expect([matches("1a", of("Drift", { root: 6, mode: "minor" })), matches("11a", of("Drift", { root: 6, mode: "minor" }))]).toEqual([false, true]);
    expect([matches("f#min", of("Drift", { root: 6, mode: "minor" })), matches("gb min", of("Drift", { root: 6, mode: "minor" }))]).toEqual([true, true]);
    expect(matches("a minor", of("In a Minor Way", C_MIN))).toBe(true);
  });
});

describe("sentence", () => {
  it("closes a message that has no full stop, so its fix can follow", () => {
    expect(sentence("No YouTube links in the text")).toBe("No YouTube links in the text.");
    expect(sentence("Arrangement Record is on. ")).toBe("Arrangement Record is on.");
    expect(sentence("Live is busy…")).toBe("Live is busy…");
  });
});

describe("shortReason", () => {
  it("keeps what a cell can hold of the engine's words for a failed job", () => {
    expect(shortReason("This video is age-restricted and YouTube asks to sign in")).toBe("Age-restricted");
    expect(shortReason("This video is private")).toBe("Private");
    expect(shortReason("The download failed: no connection to YouTube")).toBe("No connection to YouTube");
    expect(shortReason("YouTube asks to confirm this is not a bot")).toBe("YouTube asks to confirm this is not a bot");
  });
});
