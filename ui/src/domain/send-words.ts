// The send bar's words: the second lines of SEND TO LIVE and DRAG, which say what each will do. Each
// comes as wordings from the longest to the shortest; the bar shows the first that fits its button.
// The font is mono, so a wording fits when its characters do: words are shortened, never cut.

import type { BeatRange } from "@shared/engine-api";
import { plural } from "./format";
import { barsLabel, lengthLabel } from "./loop";
import type { SendStart, SendTarget } from "./options";

/** One character of a second line: 11 px Geist Mono (0.6 em wide) with 0.1 em of tracking. */
export const SUB_CHAR_PX = 11 * 0.7;

/** How many characters of a second line fit in `px`. */
export const charsIn = (px: number): number => Math.floor(px / SUB_CHAR_PX);

/** The first wording that fits in `chars` characters, else the shortest. */
export function fitWords(wordings: readonly string[], chars: number): string {
  return wordings.find((w) => w.length <= chars) ?? wordings.at(-1) ?? "";
}

const START_LONG: Record<SendStart, string> = { afterLast: "AFTER LAST CLIP", bar1: "BAR 1", playhead: "PLAYHEAD" };
const START_SHORT: Record<SendStart, string> = { afterLast: "AFTER LAST", bar1: "BAR 1", playhead: "PLAYHEAD" };

/** What the range part says: the loop's bars, the song when no loop is drawn for SEND LOOP, or nothing for SEND SONG. */
const rangeWord = (range: BeatRange | null, loopMissing: boolean): string | null => (range ? `BARS ${barsLabel(range)}` : loopMissing ? "SONG, NO LOOP" : null);

export type SendWords = { stems: number; range: BeatRange | null; loopMissing: boolean; target: SendTarget; start: SendStart };

/**
 * SEND TO LIVE's second line: "4 STEMS · BARS 33–48 · ARRANGEMENT · BAR 1"; then AFTER LAST for AFTER
 * LAST CLIP, then ARR for ARRANGEMENT (in the Session, NEW SCENE alone says where), then the same with
 * tighter separators.
 */
export function sendWordings({ stems, range, loopMissing, target, start }: SendWords): string[] {
  const head = [plural(stems, "STEM"), rangeWord(range, loopMissing)].filter((w): w is string => w !== null);
  const where: string[][] =
    target === "session"
      ? [["SESSION", "NEW SCENE"], ["NEW SCENE"]]
      : [
          ["ARRANGEMENT", START_LONG[start]],
          ["ARRANGEMENT", START_SHORT[start]],
          ["ARR", START_SHORT[start]],
        ];
  const wordings = where.map((w) => [...head, ...w].join(" · "));
  return [...new Set([...wordings, [...head, ...where.at(-1)!].join("·")])];
}

/**
 * DRAG's second line, how much goes: "4 WAV · 16 BARS" for a loop, "4 WAV · 192 BARS" for the song
 * (SONG while its length is unknown), or "4 WAV · SONG, NO LOOP"; then with tighter separators.
 */
export function dragWordings(files: number, range: BeatRange | null, loopMissing: boolean, songBars: number | null = null): string[] {
  const what = range ? lengthLabel(range).toUpperCase() : loopMissing ? "SONG, NO LOOP" : songBars ? `${songBars} BARS` : "SONG";
  return [`${files} WAV · ${what}`, `${files} WAV·${what}`];
}
