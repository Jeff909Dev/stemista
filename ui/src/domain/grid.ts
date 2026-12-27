// The song's grid: song beat 0 is its first downbeat (bar 1), a bar is 4 beats (v1 is 4/4 only), and
// analysis.beats says where each beat falls in source.wav. Before a render arrives the lanes draw the
// source's peaks on that grid, so a waveform sits on its bar lines as the render will.

import type { Analysis } from "@shared/engine-api";

export const BEATS_PER_BAR = 4;

/** The song beat bar `bar` starts on (bar 1 at beat 0). */
export const barStartBeat = (bar: number): number => (bar - 1) * BEATS_PER_BAR;
/** The bar a song beat is in. */
export const barOfBeat = (beat: number): number => Math.floor(beat / BEATS_PER_BAR + 1e-9) + 1;

/** Where the first downbeat is in `beats`: the beat nearest firstDownbeatSec. */
export function downbeatIndex(analysis: Pick<Analysis, "beats" | "firstDownbeatSec">): number {
  let best = 0;
  analysis.beats.forEach((t, i) => {
    if (Math.abs(t - analysis.firstDownbeatSec) < Math.abs((analysis.beats[best] ?? Infinity) - analysis.firstDownbeatSec)) best = i;
  });
  return best;
}

/**
 * Seconds in source.wav of song beat `beat` (fractions between two beats are linear). Before the first
 * beat and after the last one, the nearest interval carries on, as the render's pickup and tail do.
 */
export function makeBeatToSec(analysis: Pick<Analysis, "beats" | "firstDownbeatSec" | "bpm">): (beat: number) => number {
  const beats = analysis.beats;
  const i0 = downbeatIndex(analysis);
  const fallback = 60 / (analysis.bpm || 120);
  if (beats.length < 2) return (beat) => analysis.firstDownbeatSec + beat * fallback;
  const first = beats[0]!;
  const last = beats[beats.length - 1]!;
  const headStep = beats[1]! - first || fallback;
  const tailStep = last - beats[beats.length - 2]! || fallback;
  return (beat) => {
    const k = beat + i0;
    if (k <= 0) return first + k * headStep;
    if (k >= beats.length - 1) return last + (k - (beats.length - 1)) * tailStep;
    const i = Math.floor(k);
    const a = beats[i]!;
    const b = beats[i + 1]!;
    return a + (k - i) * (b - a);
  };
}

/** The other way round: the song beat that falls `sec` seconds into source.wav. */
export function makeSecToBeat(analysis: Pick<Analysis, "beats" | "firstDownbeatSec" | "bpm">): (sec: number) => number {
  const beats = analysis.beats;
  const i0 = downbeatIndex(analysis);
  const fallback = 60 / (analysis.bpm || 120);
  const end = beats.length - 1;
  if (end < 1) return (sec) => (sec - analysis.firstDownbeatSec) / fallback;
  const headStep = beats[1]! - beats[0]! || fallback;
  const tailStep = beats[end]! - beats[end - 1]! || fallback;
  return (sec) => {
    if (sec <= beats[0]!) return (sec - beats[0]!) / headStep - i0;
    if (sec >= beats[end]!) return end + (sec - beats[end]!) / tailStep - i0;
    let lo = 0;
    let hi = end;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (beats[mid]! <= sec) lo = mid;
      else hi = mid;
    }
    return lo + (sec - beats[lo]!) / (beats[hi]! - beats[lo]!) - i0;
  };
}
