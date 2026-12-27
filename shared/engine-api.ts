// stemista-engine's HTTP API (127.0.0.1:9882, JSON) and the StemistaBridge protocol it speaks to
// Live (docs/design.md). engine/src/stemista_engine/models.py mirrors these shapes with pydantic,
// field names in camelCase on the wire. A change here is a change to both sides in the same commit;
// shared/golden/engine/*.json holds one example of each type, read by both test suites.
//
//   GET    /health                       -> Health
//   GET    /live                         -> LiveState
//   GET    /settings                     -> Settings
//   PUT    /settings        Settings     -> Settings
//   POST   /jobs            JobsRequest  -> JobsAdded            the links parsed; a playlist expands
//   GET    /jobs                         -> { jobs: Job[] }      the newest paste first, its songs in their order
//   POST   /jobs/{id}/retry              -> Job
//   DELETE /jobs/{id}                    -> { ok: true }         cancels a running job, removes the row
//   POST   /jobs/clear-done              -> { jobs: Job[] }      removes the ready and canceled rows
//   GET    /songs                        -> { songs: Song[] }
//   GET    /songs/{id}                   -> Song
//   PATCH  /songs/{id}/grid  GridFix     -> Song
//   PATCH  /songs/{id}/key   KeyFix      -> Song
//   POST   /songs/{id}/render RenderRequest -> Render            cached by its parameters
//   POST   /songs/{id}/send  SendRequest -> SendResult
//   POST   /songs/{id}/clips ClipRequest -> ClipSet               a loop cut from a render, for DRAG; cached
//   GET    /songs/{id}/peaks?stem=vocals&points=2048 -> { peaks: number[] }   0..1, for the lanes
//          [&renderId=...]: the peaks of that render's file instead of the source stem
//
// Errors answer 4xx/5xx with { error: string, fix?: string }.

import type { Layout, StemFile, StemId } from "./contract";

export type Quality = "fast" | "best";

/** C = 0 ... B = 11. */
export type Key = { root: number; mode: "major" | "minor" };

export type Health = {
  ok: true;
  version: string;
  /** Separation, beat and key models present on disk; `missing` names what the first job downloads. */
  models: { ready: boolean; missing: string[] };
  bridge: BridgeHealth;
};

/**
 * - "connected": StemistaBridge answered hello with a compatible version.
 * - "missing": installed but nobody answers on 9881 (Live closed, or the control surface not chosen).
 * - "notInstalled": no StemistaBridge folder in any User Library's Remote Scripts.
 * - "incompatible": it answered with a version older than BRIDGE_VERSION.
 */
export type BridgeHealth = {
  status: "connected" | "missing" | "notInstalled" | "incompatible";
  version: string | null;
  live: string | null;
  fix: string | null;
};

export type LiveState = {
  connected: boolean;
  tempo: number | null;
  sig: [number, number] | null;
  playing: boolean;
  /** The playhead, in beats. */
  songTime: number | null;
  /** Live 12's Scale: the key when Scale mode is on, else null. */
  key: Key | null;
  scaleMode: boolean;
  /** Where the set's last clip ends, in beats (for START = AFTER LAST). */
  lastClipEnd: number | null;
};

export type Settings = {
  layout: Layout;
  quality: Quality;
  /** Where song folders go; "~/Music/Stemista" by default. */
  stemsFolder: string;
};

export type JobsRequest = { text: string; layout: Layout; quality: Quality };

/** The new rows, and how many songs stayed out: a playlist adds its first 50. */
export type JobsAdded = { jobs: Job[]; leftOut: number };

export type JobState = "queued" | "downloading" | "separating" | "analyzing" | "ready" | "failed" | "canceled";

export type Job = {
  id: string;
  url: string;
  /** Null until the video's metadata arrives. */
  title: string | null;
  state: JobState;
  /** 0..1 within the current state. */
  progress: number;
  /** Place in the queue while queued (1 = next), else null. */
  position: number | null;
  error: string | null;
  songId: string | null;
  layout: Layout;
  quality: Quality;
  createdAt: string;
  /** A sub-step with its own progress while it lasts, such as the first BEST job's 900 MB model download. */
  detail: JobDetail | null;
};

export type JobDetail = { label: string; progress: number };

export type TempoPoint = { bar: number; bpm: number };

export type KeyVote = { stem: StemId; key: Key; strength: number };

export type KeyResult = {
  /** What renders use: the override when there is one, else the detected key. */
  key: Key;
  detected: Key;
  camelot: string;
  strength: number;
  confidence: "high" | "medium" | "low";
  alternative: { key: Key; strength: number } | null;
  votes: KeyVote[];
  /** 12 values 0..1, C first: the harmonic stems' pitch-class profile, for the chroma. */
  chroma: number[];
  override: Key | null;
};

export type Analysis = {
  /** Average tempo, 0.01 BPM. */
  bpm: number;
  beatsPerBar: 4;
  /** Seconds in source.wav, every beat from Beat This!, after the grid fixes. */
  beats: number[];
  downbeats: number[];
  firstDownbeatSec: number;
  /** Whole bars before the first downbeat that a render adds to hold the pickup. */
  preBars: number;
  /** Bars from the first downbeat to the end. */
  bars: number;
  tempoCurve: TempoPoint[];
  /** The largest |bar bpm - bpm| over the bars the drums hold. */
  driftBpm: number;
  /** 0..1: how regular the downbeats are, where the drums hold the grid. */
  gridConfidence: number;
  /**
   * Bars [from, to] (from 1, inclusive) where no drum hit holds the grid (a drumless intro, a fade-out): there
   * the grid follows the music's own smoothed tempo, and `driftBpm` and `gridConfidence` leave them out.
   * Always sent by the engine; optional here until the UI reads it.
   */
  freeBars?: [number, number][];
  key: KeyResult;
};

export type Song = {
  id: string;
  title: string;
  url: string;
  durationSec: number;
  sampleRate: number;
  layout: Layout;
  quality: Quality;
  folder: string;
  source: string;
  stems: StemFile[];
  analysis: Analysis;
  /** How long the separation took, seconds. */
  splitSec: number;
  createdAt: string;
};

export type GridFix = { op: "halve" | "double" | "downbeatEarlier" | "downbeatLater" };
export type KeyFix = { key: Key | null };

export type RenderRequest = {
  /** Target tempo; renders round it to 0.01. */
  bpm: number;
  /** Semitones, -6..+6. */
  shift: number;
  method: "print" | "warp";
  formant: boolean;
  pitchDrums: boolean;
  stems: StemId[];
};

/**
 * Errors in milliseconds of four beats of the worst bar (1-based `bar`, the bar furthest from a constant grid
 * among those with a drum hit on every beat). `maxLockedMs`: the largest locked error over every beat of the song.
 */
export type GridCheck = { bar: number; unlockedMs: number[]; lockedMs: number[]; maxLockedMs: number };

export type Render = {
  id: string;
  bpm: number;
  shift: number;
  method: "print" | "warp";
  /** Song beat at file sample 0 (a bar line, <= 0). */
  firstBeat: number;
  /** Length of every file, in beats. */
  beats: number;
  files: StemFile[];
  /** For "warp": per beat, [song beat - firstBeat, seconds in the file]. */
  warpMarkers: [number, number][] | null;
  gridCheck: GridCheck;
};

/** Song beats: [startBeat, endBeat), on the song's beat grid (beat 0 is the song's bar 1). */
export type BeatRange = { startBeat: number; endBeat: number };

/**
 * Cut these song beats out of render `renderId`'s files, one WAV per stem: whole samples at the render's
 * tempo, the first sample on startBeat, length (endBeat - startBeat) beats exactly, no fades (they
 * loop seamlessly). For DRAG with SEND = LOOP; the same request answers the same files.
 */
export type ClipRequest = BeatRange & { renderId: string; stems: StemId[] };

/** The WAVs of a ClipRequest, in its stems' order. `beats` = endBeat - startBeat. */
export type ClipSet = BeatRange & { renderId: string; beats: number; bpm: number; files: StemFile[] };

export type SendRequest = RenderRequest & {
  /**
   * null: the whole song. A range sends only those song beats: every clip holds exactly them, starts
   * at START in the Arrangement or loops over them in a new Session scene; LOCATORS then adds one
   * locator at the clip's start, named after its bars ("Bars 33-48").
   */
  range: BeatRange | null;
  target: "arrangement" | "session";
  start: "afterLast" | "bar1" | "playhead";
  /** "song": Live's tempo becomes the song's first; `bpm` must then be the song's. */
  tempo: "live" | "song";
  /** Insert the tracks right after Live's selected track (else after the last track). */
  atSelected: boolean;
  fullMix: boolean;
  locators: boolean;
};

/** startBeat: the Live beat where song beat range.startBeat (0, the song's bar 1, without a range) landed. */
export type SendResult = { tracks: number; clips: number; locators: number; unwarped: number; startBeat: number };

// ---------------------------------------------------------------------------------------------
// StemistaBridge protocol: one JSON object per line each way, `id` echoed.
//
//   {"id":1,"cmd":"hello"}  -> {"id":1,"ok":true,"name":"StemistaBridge","version":"0.1.0","protocol":1,"live":"12.3.2"}
//   {"id":2,"cmd":"live"}   -> {"id":2,"ok":true, ...BridgeLive}
//   {"id":3,"cmd":"apply","plan":BridgePlan} -> {"id":3,"ok":true, ...SendResult minus startBeat}
//   any failure             -> {"id":n,"ok":false,"error":"..."}
//   a failed apply also carries what it did, the same four counts:
//                           -> {"id":3,"ok":false,"error":"DRUMS · Song: ...","tracks":1,"clips":1,"locators":0,"unwarped":0}
//
// "apply" runs on Live's main thread in small steps (one undo step for the whole plan) and answers
// when done: it may take seconds, as it writes a "markers" plan's warp markers 50 ms of work per
// tick so that Live keeps playing; wait for the reply. It makes each track whole (made, named, colored, muted, its clip made and warped)
// or not at all: the first track that fails is taken out again and the apply stops there, keeping
// the whole tracks before it. Its errors: "bad request: <why>" and "busy" (another apply runs),
// both before anything is written; "timeout"; "tempo <bpm>: <why>"; "<track name>: <why>; its track
// was taken out again" (or "; no track was made", or "; its half-made track <n> could not be taken
// out: <why>", 1-based). A locator Live does not show on its beat, or one of the user's on that
// beat, is not counted and is never an error.

export type BridgeLive = {
  tempo: number;
  sig: [number, number];
  playing: boolean;
  songTime: number;
  rootNote: number;
  scaleName: string;
  scaleMode: boolean;
  lastClipEnd: number;
};

export type BridgeTrack = {
  name: string;
  /** "#rrggbb"; the bridge picks Live's nearest color. */
  color: string;
  file: string;
  muted: boolean;
  /** Arrangement: where the clip starts, in beats. */
  startBeat: number;
  /** The clip's length in beats, the file's whole length ("markers": where the file ends by its markers). */
  lengthBeats: number;
  /**
   * "pin": warp on, the file's end pinned at lengthBeats, nothing of Live's own tempo guess in
   * between; a clip Live will not pin plays unwarped and counts in `unwarped`. "markers": these
   * [beat, seconds] markers in place of Live's own, read back to check: at least two, rising in
   * both, seconds within the file; clip beat 0 lands on startBeat. When beat 0 falls before the
   * file's first sample (by the first segment's tempo), the clip starts with the file, on the beat
   * that sample plays at, and in a Session slot it loops from the first bar line inside the file.
   * A "markers" track Live will not take fails the apply: it never counts in `unwarped`.
   */
  warp: "pin" | "markers";
  markers: [number, number][] | null;
};

export type BridgePlan = {
  target: "arrangement" | "session";
  /** Set Live's tempo first, or null. */
  tempo: number | null;
  /** Insert the tracks right after Live's selected track; false: after the last track. */
  atSelected: boolean;
  tracks: BridgeTrack[];
  locators: { beat: number; name: string }[];
  /** Session: the new scene's name. */
  sceneName: string | null;
};
