// The timeline's view: which song beats the lanes show, zoomed from one bar to the whole song. Song
// beat 0 is bar 1; the song's extent starts at its pickup bars (negative beats) and ends after its
// last bar. Every function here is pure: the controller keeps the view, the components draw it.

import { BEATS_PER_BAR } from "./grid";

export type View = { startBeat: number; beats: number };
export type Extent = { startBeat: number; endBeat: number };

/** The closest zoom: one bar on screen. */
export const MIN_VIEW_BEATS = BEATS_PER_BAR;
/** − and + halve and double the span. */
export const ZOOM_STEP = 2;
/** After the producer zooms or pans, the view stops following the playhead for this long. */
export const FOLLOW_QUIET_MS = 3000;

/** The song from its pickup to its last bar line. */
export function songExtent(song: { analysis: { preBars: number; bars: number } }): Extent {
  return { startBeat: -song.analysis.preBars * BEATS_PER_BAR, endBeat: Math.max(1, song.analysis.bars) * BEATS_PER_BAR };
}

export const extentBeats = (e: Extent): number => Math.max(MIN_VIEW_BEATS, e.endBeat - e.startBeat);

/** The whole song on screen: FIT. */
export const fitView = (e: Extent): View => ({ startBeat: e.startBeat, beats: extentBeats(e) });

/** A song opens on this many bars. */
export const OPEN_BARS = 32;

/**
 * Where a song opens: its first 32 bars, from bar 1, or from the first bar after a free-tempo intro
 * (Analysis.freeBars), where the music the grid holds starts.
 */
export function initialView(e: Extent, free: readonly [number, number][]): View {
  const intro = free.find(([a]) => a <= 1);
  const firstBar = intro ? intro[1] + 1 : 1;
  return clampView({ startBeat: (firstBar - 1) * BEATS_PER_BAR, beats: OPEN_BARS * BEATS_PER_BAR }, e);
}

/** A view inside the song: its span from one bar to the whole song, its start so the span fits. */
export function clampView(v: View, e: Extent): View {
  const beats = Math.max(MIN_VIEW_BEATS, Math.min(extentBeats(e), Number.isFinite(v.beats) ? v.beats : extentBeats(e)));
  const startBeat = Math.max(e.startBeat, Math.min(e.endBeat - beats, Number.isFinite(v.startBeat) ? v.startBeat : e.startBeat));
  return { startBeat, beats };
}

/** The view scaled by `factor` (under 1 zooms in) keeping `anchor` where it is on screen. */
export function zoomAt(v: View, factor: number, anchor: number, e: Extent): View {
  const beats = Math.max(MIN_VIEW_BEATS, Math.min(extentBeats(e), v.beats * factor));
  const frac = v.beats > 0 ? (anchor - v.startBeat) / v.beats : 0.5;
  return clampView({ startBeat: anchor - frac * beats, beats }, e);
}

/** − (dir -1) and + (dir 1): half or double the span, around the view's centre. */
export const zoomStep = (v: View, dir: 1 | -1, e: Extent): View => zoomAt(v, dir > 0 ? 1 / ZOOM_STEP : ZOOM_STEP, v.startBeat + v.beats / 2, e);

/** The view moved by `deltaBeats`. */
export const pan = (v: View, deltaBeats: number, e: Extent): View => clampView({ startBeat: v.startBeat + deltaBeats, beats: v.beats }, e);

/** The view centred on `beat`, its span kept: a click on the overview. */
export const centreOn = (v: View, beat: number, e: Extent): View => clampView({ startBeat: beat - v.beats / 2, beats: v.beats }, e);

/**
 * While the stems play, the view pages after the playhead: when it leaves the view, the next span
 * starts on the bar it plays in. Unless the producer moved the view in the last FOLLOW_QUIET_MS.
 */
export function follow(v: View, playBeat: number, e: Extent, sinceUserMs: number): View {
  if (sinceUserMs < FOLLOW_QUIET_MS) return v;
  const end = v.startBeat + v.beats;
  if (playBeat >= v.startBeat && playBeat < end) return v;
  return clampView({ startBeat: Math.floor(playBeat / BEATS_PER_BAR) * BEATS_PER_BAR, beats: v.beats }, e);
}

/** The song beat at x pixels in a timeline `width` pixels wide, and back. */
export const beatAtX = (v: View, x: number, width: number): number => v.startBeat + (width > 0 ? (x / width) * v.beats : 0);
export const xOfBeat = (v: View, beat: number, width: number): number => (v.beats > 0 ? ((beat - v.startBeat) / v.beats) * width : 0);

/** Bars between two ruler numbers so they stay apart: every bar, 2, 4, 8, 16 or 32. */
export function rulerStep(v: View, width: number, minLabelPx = 44): number {
  const pxPerBar = width > 0 ? (width / v.beats) * BEATS_PER_BAR : 0;
  for (const step of [1, 2, 4, 8, 16, 32]) if (pxPerBar * step >= minLabelPx) return step;
  return 64;
}

/** The ruler's marks for a view: bar lines with a number every `step` bars, and beat ticks when the beats are far enough apart. */
export function rulerMarks(v: View, width: number): { bars: { bar: number; x: number; label: boolean }[]; beats: number[]; step: number } {
  const step = rulerStep(v, width);
  const pxPerBeat = width > 0 ? width / v.beats : 0;
  const firstBar = Math.floor(v.startBeat / BEATS_PER_BAR) + 1;
  const lastBar = Math.ceil((v.startBeat + v.beats) / BEATS_PER_BAR) + 1;
  const bars: { bar: number; x: number; label: boolean }[] = [];
  const barEvery = pxPerBeat * BEATS_PER_BAR >= 6 ? 1 : step;
  for (let bar = firstBar; bar <= lastBar; bar++) {
    if ((bar - 1) % barEvery !== 0) continue;
    const x = xOfBeat(v, (bar - 1) * BEATS_PER_BAR, width);
    if (x < -1 || x > width + 1) continue;
    bars.push({ bar, x, label: (bar - 1) % step === 0 });
  }
  const beats: number[] = [];
  if (pxPerBeat >= 14)
    for (let b = Math.ceil(v.startBeat); b < v.startBeat + v.beats; b++) if (b % BEATS_PER_BAR !== 0) beats.push(xOfBeat(v, b, width));
  return { bars, beats, step };
}

/** The narrowest FREE band, CSS px, that carries its "FREE" label. */
export const FREE_LABEL_MIN_PX = 40;

/**
 * Where a band's label of `w` px goes, between x0 and x1 (CSS px, the band as it shows): the first
 * gap from the left between the `taken` stretches (the ruler's bar numbers) that holds it, `margin`
 * px clear of each; null for a band under FREE_LABEL_MIN_PX or with no such gap.
 */
export function bandLabelX(x0: number, x1: number, taken: readonly (readonly [number, number])[], w: number, margin = 3): number | null {
  if (x1 - x0 < FREE_LABEL_MIN_PX) return null;
  let at = x0 + margin;
  for (const [a, b] of [...taken].filter(([a, b]) => b > x0 && a < x1).sort((p, q) => p[0] - q[0])) {
    if (a - margin - at >= w) return at;
    at = Math.max(at, b + margin);
  }
  return x1 - margin - at >= w ? at : null;
}

/** "16 bars", "1 bar", "2½ bars": the visible span in words. */
export function spanLabel(beats: number): string {
  const bars = beats / BEATS_PER_BAR;
  const rounded = Math.round(bars * 2) / 2;
  const text = Number.isInteger(rounded) ? String(rounded) : `${Math.floor(rounded)}½`;
  return `${text} ${rounded === 1 ? "bar" : "bars"}`;
}
