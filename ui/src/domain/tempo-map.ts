// TEMPO MAP's geometry: the song's tempo bar by bar against the straight line it is locked to. The
// curve is drawn in a 400 x 100 box; y is in percent of the chart's height, top = fastest.

import type { TempoPoint } from "@shared/engine-api";

export const MAP_WIDTH = 400;
export const MAP_HEIGHT = 100;

export type TempoMap = {
  /** BPM at the chart's top and bottom edges. */
  top: number;
  bottom: number;
  /** Grid lines: their BPM, label and height. */
  ticks: { bpm: number; label: string; y: number }[];
  /** The source's tempo curve as an SVG path. */
  path: string;
  /** The locked line: its height, and the edge it is pinned to when the target is far off the curve. */
  lock: { y: number; pinned: "top" | "bottom" | null };
  /** The bar numbers under the chart. */
  xLabels: number[];
};

const STEPS = [0.05, 0.1, 0.2, 0.25, 0.4, 0.5, 1, 2, 2.5, 5, 10];
/** The lock line joins the curve's range when it is this close to it, else it is pinned to an edge. */
const LOCK_REACH = 1.5;
/** A pinned lock line sits this far inside the edge, so its 2 px stroke shows whole. */
const PIN_INSET = 1.5;
/** The narrowest range the chart shows, so a steady machine-made track does not look like it drifts. */
const MIN_SPAN = 1.12;

/** x of a bar in the 400-wide box (bar 1 at 0, the last bar at 400), or in percent with `of = 100`. */
export const barX = (bar: number, bars: number, of = MAP_WIDTH): number => (bars > 1 ? ((bar - 1) / (bars - 1)) * of : 0);

export function tempoMap(curve: readonly TempoPoint[], bars: number, lockBpm: number | null): TempoMap {
  const values = curve.map((p) => p.bpm);
  const cMin = values.length ? Math.min(...values) : (lockBpm ?? 120);
  const cMax = values.length ? Math.max(...values) : (lockBpm ?? 120);
  const reach = lockBpm !== null && lockBpm >= cMin - LOCK_REACH && lockBpm <= cMax + LOCK_REACH;
  const lo = reach ? Math.min(cMin, lockBpm) : cMin;
  const hi = reach ? Math.max(cMax, lockBpm) : cMax;
  const span = Math.max(hi - lo, MIN_SPAN) * 1.25;
  const mid = (lo + hi) / 2;
  const top = mid + span / 2;
  const bottom = mid - span / 2;
  const y = (bpm: number) => ((top - bpm) / (top - bottom)) * MAP_HEIGHT;

  const margin = span * 0.08;
  let ticks: TempoMap["ticks"] = [];
  for (const step of STEPS) {
    const first = Math.ceil((bottom + margin) / step);
    const last = Math.floor((top - margin) / step);
    if (last - first + 1 > 3) continue;
    const digits = step < 0.1 ? 2 : step < 1 ? 1 : 0;
    for (let k = last; k >= first; k--) ticks.push({ bpm: k * step, label: (k * step).toFixed(digits), y: y(k * step) });
    break;
  }
  if (!ticks.length) ticks = [{ bpm: mid, label: mid.toFixed(1), y: 50 }];

  const path = curve
    .map((p, i) => `${i === 0 ? "M" : "L"}${barX(p.bar, bars).toFixed(1)} ${y(p.bpm).toFixed(2)}`)
    .join("");

  const lock: TempoMap["lock"] =
    lockBpm === null ? { y: 50, pinned: null } : reach ? { y: y(lockBpm), pinned: null } : lockBpm > top ? { y: PIN_INSET, pinned: "top" } : { y: MAP_HEIGHT - PIN_INSET, pinned: "bottom" };

  const xLabels = bars > 4 ? [0, 1, 2, 3].map((k) => 1 + Math.round((bars * k) / 4)).concat(bars) : [1, Math.max(1, bars)];
  return { top, bottom, ticks, path, lock, xLabels };
}
