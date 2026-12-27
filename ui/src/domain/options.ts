// The producer's choices on the screen. They go to the plugin with state.save, are saved with the
// Live set and come back as PluginState.savedUi, so a reopened set looks as it was left.

import { STEM_IDS, type LaunchQuantize, type StemId } from "@shared/contract";
import type { Key } from "@shared/engine-api";
import { mod12, SHIFT_MAX, SHIFT_MIN } from "./keys";
import type { Region } from "./loop";
import type { View } from "./view";

export type TempoTarget = "live" | "song";
export type Method = "print" | "warp";
/** The key to play in: Live's (or, while Live says none, the producer's pick), the producer's pick, or the song's own. */
export type KeyTarget = "live" | "pick" | "original";
export type SendTarget = "arrangement" | "session";
export type SendStart = "afterLast" | "bar1" | "playhead";
/** SEND SONG / LOOP: what both ways out take, the whole song or the loop drawn on the ruler. */
export type SendRange = "song" | "loop";

/** What the screen keeps of a song while another one is on it: its loop, what SEND takes, its view, its shift and its start mark. */
export type Kept = { loop: boolean; loopRegion: Region | null; sendRange: SendRange; view: View | null; shift: number | null; cueBeat: number | null };
/** How many songs a set keeps that way; the ones left longest ago go first. */
export const KEPT_MAX = 64;

export type Options = {
  /** The song on screen; null before one is picked. */
  songId: string | null;
  tempoTarget: TempoTarget;
  method: Method;
  keyTarget: KeyTarget;
  /** The key the producer picked: played with PICK, and with LIVE while Live says none (no bridge, or its Scale off). */
  manualKey: Key | null;
  /** SHIFT −/+: semitones that replace the key match's move, or null for the match. */
  shift: number | null;
  formant: boolean;
  pitchDrums: boolean;
  launch: LaunchQuantize;
  /** FOLLOW LIVE: Live's play and stop start and stop the stems, from the start mark (stems.follow). */
  followHost: boolean;
  /** LOOP on: playback wraps inside `loopRegion`. Off keeps the region, so LOOP brings it back. */
  loop: boolean;
  /** The loop drawn with the mouse, in song beats; null before one is drawn. */
  loopRegion: Region | null;
  /** The timeline's view (zoom and scroll); null: the whole song. */
  view: View | null;
  /** Stems whose send LED is off: they still play, they are not sent or dragged. */
  sendOff: StemId[];
  mute: StemId[];
  solo: StemId[];
  atSelected: boolean;
  fullMix: boolean;
  locators: boolean;
  target: SendTarget;
  start: SendStart;
  /** Drawing a loop, or turning LOOP on, picks "loop": what is lit is what leaves. "loop" acts as "song" while none is drawn. */
  sendRange: SendRange;
  /** The songs left, by id: each comes back as it was. A ready song that is not here was never opened. */
  kept: Record<string, Kept>;
};

export const DEFAULT_OPTIONS: Options = {
  songId: null,
  tempoTarget: "live",
  method: "print",
  keyTarget: "live",
  manualKey: null,
  shift: null,
  formant: true,
  pitchDrums: false,
  launch: "bar",
  followHost: true,
  loop: false,
  loopRegion: null,
  view: null,
  sendOff: [],
  mute: [],
  solo: [],
  atSelected: true,
  fullMix: true,
  locators: false,
  target: "arrangement",
  start: "bar1",
  sendRange: "song",
  kept: {},
};

/** `kept` with `id` as the song left last, no longer than KEPT_MAX. */
export function keepSong(kept: Options["kept"], id: string, what: Kept): Options["kept"] {
  const entries = Object.entries(kept).filter(([k]) => k !== id);
  return Object.fromEntries([...entries, [id, what] as const].slice(-KEPT_MAX));
}

/** savedUi's version: a set saved by a later build with another shape falls back to the defaults. */
export const SAVED_UI_VERSION = 1;

export const savedUiOf = (options: Options): Record<string, unknown> => ({ v: SAVED_UI_VERSION, options });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const pick = <T extends string>(v: unknown, values: readonly T[], fallback: T): T => (values.includes(v as T) ? (v as T) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const stems = (v: unknown): StemId[] => (Array.isArray(v) ? STEM_IDS.filter((s) => v.includes(s)) : []);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const regionOf = (v: unknown): Region | null => (isRecord(v) && num(v.startBeat) && num(v.endBeat) && v.endBeat > v.startBeat ? { startBeat: v.startBeat, endBeat: v.endBeat } : null);
const viewOf = (v: unknown): View | null => (isRecord(v) && num(v.startBeat) && num(v.beats) && v.beats > 0 ? { startBeat: v.startBeat, beats: v.beats } : null);
const keyOf = (v: unknown): Key | null =>
  isRecord(v) && Number.isInteger(v.root) && (v.mode === "major" || v.mode === "minor") ? { root: mod12(v.root as number), mode: v.mode } : null;

const shiftOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= SHIFT_MIN && v <= SHIFT_MAX ? v : null);
const keptOf = (v: unknown): Options["kept"] =>
  isRecord(v)
    ? Object.fromEntries(
        Object.entries(v)
          .filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]))
          .slice(-KEPT_MAX)
          .map(([id, k]) => [id, { loop: bool(k.loop, false), loopRegion: regionOf(k.loopRegion), sendRange: pick(k.sendRange, ["song", "loop"] as const, k.loop === true ? "loop" : "song"), view: viewOf(k.view), shift: shiftOf(k.shift), cueBeat: num(k.cueBeat) ? k.cueBeat : null }]),
      )
    : {};

/**
 * The options a Live set saved, field by field: what is missing or malformed takes its default, so a
 * set saved by an older build still opens. Null when there is nothing of ours to read.
 */
export function parseSavedUi(saved: Record<string, unknown> | null): Options | null {
  if (!saved || saved.v !== SAVED_UI_VERSION || !isRecord(saved.options)) return null;
  const o = saved.options;
  const d = DEFAULT_OPTIONS;
  return {
    songId: typeof o.songId === "string" ? o.songId : null,
    tempoTarget: pick(o.tempoTarget, ["live", "song"] as const, d.tempoTarget),
    method: pick(o.method, ["print", "warp"] as const, d.method),
    keyTarget: pick(o.keyTarget, ["live", "pick", "original"] as const, d.keyTarget),
    manualKey: keyOf(o.manualKey),
    shift: shiftOf(o.shift),
    formant: bool(o.formant, d.formant),
    pitchDrums: bool(o.pitchDrums, d.pitchDrums),
    launch: pick(o.launch, ["now", "beat", "bar"] as const, d.launch),
    followHost: bool(o.followHost, d.followHost),
    loop: bool(o.loop, d.loop),
    loopRegion: regionOf(o.loopRegion),
    view: viewOf(o.view),
    sendOff: stems(o.sendOff),
    mute: stems(o.mute),
    solo: stems(o.solo),
    atSelected: bool(o.atSelected, d.atSelected),
    fullMix: bool(o.fullMix, d.fullMix),
    locators: bool(o.locators, d.locators),
    target: pick(o.target, ["arrangement", "session"] as const, d.target),
    start: pick(o.start, ["afterLast", "bar1", "playhead"] as const, d.start),
    sendRange: pick(o.sendRange, ["song", "loop"] as const, d.sendRange),
    kept: keptOf(o.kept),
  };
}

/** Adds or removes `stem` from a list, keeping lane order. */
export function flip(list: readonly StemId[], stem: StemId): StemId[] {
  return list.includes(stem) ? list.filter((s) => s !== stem) : STEM_IDS.filter((s) => s === stem || list.includes(s));
}
