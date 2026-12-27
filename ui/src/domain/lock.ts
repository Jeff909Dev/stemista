// TEMPO LOCK and KEY LOCK as numbers: the tempo and the key the stems play at, and the render and
// send requests that carry them to the engine (docs/design.md § Tempo lock, § Key lock).

import type { StemId } from "@shared/contract";
import type { BeatRange, Key, LiveState, RenderRequest, SendRequest, Song } from "@shared/engine-api";
import { clampShift, keyShift, transpose } from "./keys";
import type { Options } from "./options";

/** Live 12's key: what its Scale says while Scale mode is on, read by the bridge; else none. */
export function liveKey(live: LiveState | null): Key | null {
  return live?.connected && live.scaleMode && live.key ? live.key : null;
}

export type KeyPlan = {
  /**
   * Where the key aimed at comes from: Live's Scale, the producer's pick (no Live key), or the song
   * itself (ORIGINAL, or LIVE with neither a Live key nor a pick).
   */
  from: "live" | "manual" | "original";
  /** The key aimed at. */
  target: Key;
  /** The key match's move, in [-6, +5]. */
  auto: number;
  /** The move the stems get: SHIFT's when the producer set one, else the match's. */
  shift: number;
  overridden: boolean;
  /** The song's key moved by `shift`: what the stems sound in. */
  result: Key;
};

export function planKey(songKey: Key, options: Pick<Options, "keyTarget" | "manualKey" | "shift">, live: LiveState | null): KeyPlan {
  const fromLive = options.keyTarget === "live" ? liveKey(live) : null;
  const manual = options.keyTarget !== "original" && !fromLive ? options.manualKey : null;
  const from: KeyPlan["from"] = fromLive ? "live" : manual ? "manual" : "original";
  const target = fromLive ?? manual ?? songKey;
  const auto = from === "original" ? 0 : keyShift(songKey, target);
  const overridden = options.shift !== null;
  const shift = clampShift(options.shift ?? auto);
  return { from, target, auto, shift, overridden, result: transpose(songKey, shift) };
}

/** Renders and sends ask for tempos to 0.01 BPM. */
export const roundBpm = (bpm: number): number => Math.round(bpm * 100) / 100;

/** The tempo the stems are rendered at: Live's (null until the plugin reports it), or the song's average. */
export function targetBpm(tempoTarget: Options["tempoTarget"], hostBpm: number | null, song: Pick<Song, "analysis">): number | null {
  if (tempoTarget === "song") return roundBpm(song.analysis.bpm);
  return hostBpm && hostBpm > 0 ? roundBpm(hostBpm) : null;
}

/** How much the stems stretch to reach the target, in percent: + is faster. */
export const stretchPercent = (target: number, source: number): number => (source > 0 ? (target / source - 1) * 100 : 0);

/** The song's stems in lane order. */
export const songStems = (song: Pick<Song, "stems">): StemId[] => song.stems.map((s) => s.stem);

/** The stems the send LED keeps on, in lane order: what SEND TO LIVE and DRAG take. */
export const sendStems = (song: Pick<Song, "stems">, sendOff: readonly StemId[]): StemId[] => songStems(song).filter((s) => !sendOff.includes(s));

/**
 * What the plugin plays: every stem of the song (a stem off for sending still plays), printed on a
 * straight grid at the target tempo. METHOD only changes what is sent.
 */
export function playbackRender(song: Song, bpm: number, plan: KeyPlan, options: Pick<Options, "formant" | "pitchDrums">): RenderRequest {
  return { bpm, shift: plan.shift, method: "print", formant: options.formant, pitchDrums: options.pitchDrums, stems: songStems(song) };
}

/**
 * The identity of a render: the song as it is now (a grid fix changes its beats, so the same song
 * renders again) and the request. Two equal keys are the same render.
 */
export function renderKey(song: Song, request: RenderRequest): string {
  const a = song.analysis;
  return JSON.stringify([song.id, a.bpm, a.firstDownbeatSec, a.beats.length, a.beats[0] ?? 0, request]);
}

/** SEND TO LIVE's request: the send bar's choices, and `range` (the loop with SEND LOOP, else null for the song). */
export function sendRequest(song: Song, bpm: number, plan: KeyPlan, options: Options, range: BeatRange | null): SendRequest {
  return {
    bpm,
    shift: plan.shift,
    method: options.method,
    formant: options.formant,
    pitchDrums: options.pitchDrums,
    stems: sendStems(song, options.sendOff),
    range,
    target: options.target,
    start: options.start,
    tempo: options.tempoTarget,
    atSelected: options.atSelected,
    fullMix: options.fullMix,
    locators: options.locators,
  };
}

/** DRUMS move only with PITCH DRUMS on; every other stem follows the key. */
export const stemPitched = (stem: StemId, pitchDrums: boolean): boolean => stem !== "drums" || pitchDrums;
