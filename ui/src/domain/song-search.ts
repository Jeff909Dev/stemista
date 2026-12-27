import type { Song } from "@shared/engine-api";
import { fmtBpm } from "./format";
import { camelot, mod12 } from "./keys";

const fold = (text: string): string => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/♯/g, "#").replace(/♭/g, "b").toLowerCase();

/** "a min", "f#maj", "c minor": a key typed whole, not two loose words. */
const KEY = /(?:^|\s)([a-g][#b]?)\s*(maj|min)(?:or)?(?=\s|$)/;
const NOTES: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
/** The note typed, sharp or flat: "g#" is "ab". */
const rootOf = (note: string): number => mod12((NOTES[note[0]!] ?? 0) + (note[1] === "#" ? 1 : note[1] === "b" ? -1 : 0));
const CAMELOT = /^(?:[1-9]|1[0-2])[ab]$/;

/** The song has all that `query` says: a key ("a min"), a Camelot code ("8a"), and words of its title or tempo ("123"), accents and case aside. */
export function matches(query: string, song: Pick<Song, "title"> & { analysis: Pick<Song["analysis"], "bpm" | "key"> }): boolean {
  const { key } = song.analysis.key;
  const text = fold(`${song.title} ${fmtBpm(song.analysis.bpm)}`);
  const title = fold(song.title);
  let rest = fold(query);
  const asked = rest.match(KEY);
  // A title can hold those words too ("In a Minor Way"): what is typed as it stands there also finds it.
  if (asked && !title.includes(asked[0].trim())) {
    if (rootOf(asked[1]!) !== mod12(key.root) || asked[2] !== (key.mode === "minor" ? "min" : "maj")) return false;
    rest = rest.replace(KEY, " ");
  }
  return rest
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => (CAMELOT.test(word) && word === fold(camelot(key))) || text.includes(word));
}
