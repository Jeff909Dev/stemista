// The lanes' waveforms, column by column: for each pixel column of a canvas, the loudest peak of the
// beats it covers. A render's peaks lie on its straight grid (file sample 0 at song beat firstBeat,
// `beats` long), so a beat maps to a peak index linearly; the source's peaks go through the song's
// beat map. Zoomed in past the peaks' resolution, a column takes the value between its two nearest
// peaks, so the drawing stays smooth instead of stepping.

import type { View } from "./view";

export type PeakSource =
  | { kind: "render"; peaks: readonly number[]; firstBeat: number; beats: number }
  | { kind: "source"; peaks: readonly number[]; durationSec: number; beatToSec: (beat: number) => number };

/** Peaks a lane asks for: about 64 a bar, from 2048 to 32768. */
export const peakPoints = (beats: number): number => Math.max(2048, Math.min(32768, Math.round((beats / 4) * 64)));

/** Where song beat `beat` falls among the source's peaks, as a fractional index. */
function indexOf(src: PeakSource, beat: number): number {
  const n = src.peaks.length;
  if (src.kind === "render") return src.beats > 0 ? ((beat - src.firstBeat) / src.beats) * n : 0;
  return src.durationSec > 0 ? (src.beatToSec(beat) / src.durationSec) * n : 0;
}

/** `width` columns over the view: each 0..1. */
export function waveColumns(src: PeakSource, view: View, width: number): Float32Array {
  const out = new Float32Array(Math.max(0, Math.floor(width)));
  const n = src.peaks.length;
  if (!n || width <= 0) return out;
  // Between two peaks, the neighbours of the first and last peak are themselves: no fade at the file's ends.
  const peak = (i: number) => src.peaks[Math.max(0, Math.min(n - 1, i))] ?? 0;
  let next = indexOf(src, view.startBeat);
  for (let c = 0; c < out.length; c++) {
    const from = next;
    next = indexOf(src, view.startBeat + ((c + 1) / out.length) * view.beats);
    if (next <= 0 || from >= n) continue;
    if (next - from < 1) {
      const mid = (from + next) / 2 - 0.5;
      const i = Math.floor(mid);
      out[c] = peak(i) + (peak(i + 1) - peak(i)) * (mid - i);
      continue;
    }
    let a = 0;
    for (let i = Math.max(0, Math.floor(from)); i < Math.min(n, Math.ceil(next)); i++) a = Math.max(a, src.peaks[i] ?? 0);
    out[c] = a;
  }
  return out;
}
