// Keys: their labels and Camelot codes (shared/golden/camelot.json) and the key match, the
// shortest move from a song's key to a target key (shared/golden/key-shift.json, docs/design.md
// § Key lock). The engine implements the same rules; both run the goldens.

import type { Key } from "@shared/engine-api";

/** C = 0 ... B = 11, spelled as the goldens spell them: flats for Eb, Ab and Bb, sharps for C# and F#. */
export const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"] as const;

export const SHIFT_MIN = -6;
export const SHIFT_MAX = 6;

export const mod12 = (n: number): number => ((n % 12) + 12) % 12;

/** "A MIN", "Eb MAJ". */
export function keyLabel(key: Key): string {
  return `${NOTE_NAMES[mod12(key.root)]} ${key.mode === "minor" ? "MIN" : "MAJ"}`;
}

/**
 * The Camelot wheel: a fifth up is one step round it. Ab minor is 1A and B major 1B, so a key's number
 * is its fifths from there, plus one.
 */
export function camelot(key: Key): string {
  const home = key.mode === "minor" ? 8 : 11;
  return `${mod12((key.root - home) * 7) + 1}${key.mode === "minor" ? "A" : "B"}`;
}

export const sameKey = (a: Key | null | undefined, b: Key | null | undefined): boolean =>
  !!a && !!b && mod12(a.root) === mod12(b.root) && a.mode === b.mode;

/**
 * Semitones that take `source` to `target`, in [-6, +5]. Same mode: to the target's root. A major song
 * to a minor target goes to the target's relative major (root + 3); a minor song to a major target, to
 * its relative minor (root + 9), so the song keeps its mode and lands on the target's notes.
 */
export function keyShift(source: Key, target: Key): number {
  const offset = source.mode === target.mode ? 0 : source.mode === "major" ? 3 : 9;
  const move = mod12(target.root + offset - source.root);
  return move > 5 ? move - 12 : move;
}

/** The key a song sounds in once moved by `shift` semitones: its mode stays. */
export const transpose = (key: Key, shift: number): Key => ({ root: mod12(key.root + shift), mode: key.mode });

export const clampShift = (shift: number): number => Math.max(SHIFT_MIN, Math.min(SHIFT_MAX, Math.round(shift)));

/** "+3 st", "−2 st" (a true minus sign), "0 st". */
export function shiftLabel(shift: number): string {
  return `${shift > 0 ? "+" : shift < 0 ? "−" : ""}${Math.abs(shift)} st`;
}

/** The seven pitch classes of the key's scale (natural minor or major), for the chroma. */
export function scaleOf(key: Key): number[] {
  const steps = key.mode === "minor" ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  return steps.map((s) => mod12(key.root + s));
}

/** Every key, minors first then majors, each from C: the pickers' order. */
export const ALL_KEYS: readonly Key[] = (["minor", "major"] as const).flatMap((mode) => NOTE_NAMES.map((_, root) => ({ root, mode })));
