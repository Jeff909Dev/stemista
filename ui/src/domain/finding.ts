// The bars no drum hit holds the grid in (the engine's Analysis.freeBars), and how the grid check says them.

import type { Song } from "@shared/engine-api";

/** The engine's free-tempo bars (Analysis.freeBars): ranges no drum hit holds the grid in; empty from an older engine. */
export const freeBars = (song: Pick<Song, "analysis">): [number, number][] => song.analysis.freeBars ?? [];

/**
 * The finding for free-tempo bars: "Free-tempo intro, bars 1–21: the grid follows it"; an outro, a
 * stretch in the middle, or several ranges in one line. Null when the grid holds everywhere.
 */
export function freeTempoText(song: Pick<Song, "analysis">): string | null {
  const ranges = freeBars(song);
  if (!ranges.length) return null;
  const bars = song.analysis.bars;
  const span = ([a, b]: [number, number]) => (a === b ? `bar ${a}` : `bars ${a}–${b}`);
  if (ranges.length === 1) {
    const [a, b] = ranges[0]!;
    if (a <= 1) return `Free-tempo intro, ${span([a, b])}: the grid follows it`;
    if (b >= bars) return `Free-tempo outro, ${span([a, b])}: the grid follows it`;
    return `Free tempo in ${span([a, b])}: the grid follows it`;
  }
  const list = ranges.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`));
  return `Free tempo in bars ${list.slice(0, -1).join(", ")} and ${list.at(-1)}: the grid follows them`;
}
