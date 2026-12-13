// The title row's FINDING: the most important fact about this song's sync, in one line. Ordered by
// what the producer must act on first: a render that failed, a key the engine is not sure of, a grid
// that would flam, free-tempo bars the grid bends to (the engine's Analysis.freeBars); else what is
// true when all is well.

import type { GridCheck, Song } from "@shared/engine-api";
import { fmtMs } from "./format";
import { lockedInk } from "./grid-ink";

export type Finding = { text: string; tone: "ok" | "warn" | "bad" | "info" };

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

export type FindingInput = {
  song: Song;
  check: GridCheck | null;
  renderFailed: string | null;
  rendering: boolean;
  tempoTarget: "live" | "song";
};

export function findingOf({ song, check, renderFailed, rendering, tempoTarget }: FindingInput): Finding {
  if (renderFailed) return { text: `Render failed: ${renderFailed}`, tone: "bad" };
  const key = song.analysis.key;
  if (!key.override && key.confidence === "low") return { text: "Key confidence LOW: check it", tone: "warn" };
  if (check && lockedInk(check.maxLockedMs) === "var(--st-bad)") return { text: `Worst beat ${fmtMs(check.maxLockedMs)} off the grid in bar ${check.bar}: check BEAT 1 and the tempo`, tone: "bad" };
  const free = freeTempoText(song);
  if (free) return { text: free, tone: "info" };
  if (!check) return { text: rendering ? "Rendering on the grid…" : "Waiting for the render", tone: "info" };
  return { text: `Locked to ${tempoTarget === "live" ? "Live" : "the song's tempo"} · worst beat ${fmtMs(check.maxLockedMs)}`, tone: lockedInk(check.maxLockedMs) === "var(--st-ok)" ? "ok" : "info" };
}
