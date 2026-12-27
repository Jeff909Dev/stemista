// Loops drawn with the mouse: a region of song beats, snapped to bars (or beats when zoomed in close),
// drawn by a drag, resized by its edges, moved by its body; a press that does not move is a click
// that sets where playback starts. Pure functions: the timeline's gestures call them.

import { BEATS_PER_BAR } from "./grid";
import type { Extent, View } from "./view";

export type Region = { startBeat: number; endBeat: number };

/** A press that moves less than this, in pixels, is a click. */
export const CLICK_PX = 4;
/** With a loop already drawn a press must move this far to draw another, so a shaky click never replaces it. */
export const REDRAW_PX = 12;
/** An edge grabs within this many pixels of it, either side. */
export const EDGE_PX = 10;
/** Under this many bars on screen, loops snap to beats instead of bars. */
export const BEAT_SNAP_BARS = 4;

/** What a loop snaps to in this view: a bar, or a beat when fewer than BEAT_SNAP_BARS bars show. */
export const snapUnit = (v: View): number => (v.beats < BEAT_SNAP_BARS * BEATS_PER_BAR ? 1 : BEATS_PER_BAR);

export const snapFloor = (beat: number, unit: number): number => Math.floor(beat / unit + 1e-9) * unit;
export const snapRound = (beat: number, unit: number): number => Math.round(beat / unit) * unit;

const within = (r: Region, e: Extent): Region => ({ startBeat: Math.max(e.startBeat, r.startBeat), endBeat: Math.min(e.endBeat, r.endBeat) });

/**
 * The region a drag from `anchor` to `beat` draws: from the unit the drag started in to the end of
 * the unit it is in now, whichever way it goes, never shorter than one unit.
 */
export function drawRegion(anchor: number, beat: number, unit: number, e: Extent): Region {
  const lo = Math.min(anchor, beat);
  const hi = Math.max(anchor, beat);
  const startBeat = snapFloor(lo, unit);
  const endBeat = Math.max(startBeat + unit, snapFloor(hi, unit) + unit);
  return within({ startBeat, endBeat }, e);
}

/** The region with one edge dragged to `beat`, snapped, never past the other edge less one unit. */
export function resizeRegion(r: Region, edge: "start" | "end", beat: number, unit: number, e: Extent): Region {
  const at = snapRound(beat, unit);
  const next = edge === "start" ? { startBeat: Math.min(at, r.endBeat - unit), endBeat: r.endBeat } : { startBeat: r.startBeat, endBeat: Math.max(at, r.startBeat + unit) };
  return within(next, e);
}

/** The region moved by `delta` beats in whole units, kept inside the song with its length. */
export function moveRegion(r: Region, delta: number, unit: number, e: Extent): Region {
  const length = r.endBeat - r.startBeat;
  const moved = r.startBeat + snapRound(delta, unit);
  const startBeat = Math.max(e.startBeat, Math.min(e.endBeat - length, moved));
  return { startBeat, endBeat: startBeat + length };
}

/** One bar as a region: a double-click on the ruler. */
export const barRegion = (bar: number): Region => ({ startBeat: (bar - 1) * BEATS_PER_BAR, endBeat: bar * BEATS_PER_BAR });

/** Half the loop, from its start: down to one beat; null when it cannot be halved. */
export function halveRegion(r: Region): Region | null {
  const length = Math.floor((r.endBeat - r.startBeat) / 2);
  return length >= 1 ? { startBeat: r.startBeat, endBeat: r.startBeat + length } : null;
}

/** Twice the loop, from its start; null when the song ends before it. */
export function doubleRegion(r: Region, e: Extent): Region | null {
  const endBeat = r.startBeat + (r.endBeat - r.startBeat) * 2;
  return endBeat <= e.endBeat ? { startBeat: r.startBeat, endBeat } : null;
}

/** The loop moved by its own length, back (-1) or on (1): the next 8 bars; null past the song's ends. */
export function jumpRegion(r: Region, dir: 1 | -1, e: Extent): Region | null {
  const by = (r.endBeat - r.startBeat) * dir;
  const next = { startBeat: r.startBeat + by, endBeat: r.endBeat + by };
  return next.startBeat >= e.startBeat && next.endBeat <= e.endBeat ? next : null;
}

/**
 * What a press at `beat` takes hold of: an edge (within `edgeBeats`, and never more than a third of a
 * short loop, so its body stays in reach), the body, or nothing.
 */
export function hitRegion(r: Region | null, beat: number, maxEdgeBeats: number): "start" | "end" | "body" | null {
  if (!r) return null;
  const inside = beat > r.startBeat && beat < r.endBeat;
  const edgeBeats = inside ? Math.min(maxEdgeBeats, (r.endBeat - r.startBeat) / 3) : maxEdgeBeats;
  const toStart = Math.abs(beat - r.startBeat);
  const toEnd = Math.abs(beat - r.endBeat);
  if (toStart <= edgeBeats && toStart <= toEnd) return "start";
  if (toEnd <= edgeBeats) return "end";
  if (inside) return "body";
  return null;
}

/** A press and its release, `dx` pixels apart: a click or a drag. With a loop drawn, a drag needs more. */
export const gestureOf = (dx: number, hasLoop = false): "click" | "drag" => (Math.abs(dx) < (hasLoop ? REDRAW_PX : CLICK_PX) ? "click" : "drag");

/** bar.beat of a song beat, each from 1: beat 128 is "33.1". */
const position = (beat: number): string => `${Math.floor(beat / BEATS_PER_BAR) + 1}.${Math.floor(((beat % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR) + 1}`;

/** "16 bars", "1 bar", "6 beats": a region's length, in bars when it holds whole bars. */
export function lengthLabel(r: Region): string {
  const beats = r.endBeat - r.startBeat;
  return beats % BEATS_PER_BAR === 0 ? `${beats / BEATS_PER_BAR} ${beats === BEATS_PER_BAR ? "bar" : "bars"}` : `${beats} ${beats === 1 ? "beat" : "beats"}`;
}

/** "33–48 · 16 bars": the bars it holds and its length. */
export const regionLabel = (r: Region): string => `${barsLabel(r)} · ${lengthLabel(r)}`;

/**
 * The bars a region holds, first and last both in: "33–48" for bars 33 to 48, "33" for one bar, and
 * bar.beat of its first and last beat, "33.3–35.1", when it does not sit on bar lines. The words of
 * SEND LOOP, of the send's message and of the locator the bridge names "Bars 33-48".
 */
export function barsLabel(r: Region): string {
  const onBars = r.startBeat % BEATS_PER_BAR === 0 && r.endBeat % BEATS_PER_BAR === 0;
  if (!onBars) return `${position(r.startBeat)}–${position(r.endBeat - 1)}`;
  const first = r.startBeat / BEATS_PER_BAR + 1;
  const last = r.endBeat / BEATS_PER_BAR;
  return first === last ? `${first}` : `${first}–${last}`;
}
