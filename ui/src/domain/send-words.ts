// What the two ways out will do, in one line each: the accessible names and tooltips of SEND TO LIVE and
// DRAG. The row itself shows the choices, so the buttons do not repeat them.

import type { BeatRange } from "@shared/engine-api";
import { plural } from "./format";
import { barsLabel, lengthLabel } from "./loop";
import type { SendStart, SendTarget } from "./options";

const START: Record<SendStart, string> = { afterLast: "AFTER LAST CLIP", bar1: "BAR 1", playhead: "PLAYHEAD" };

/** `tracks` counts the full mix too: it is what appears in Live. */
export type SendWords = { tracks: number; range: BeatRange | null; target: SendTarget; start: SendStart };

/** "5 TRACKS · BARS 33–48 · ARRANGEMENT · BAR 1"; in the Session, "5 TRACKS · SESSION · NEW SCENE". */
export function sendSummary({ tracks, range, target, start }: SendWords): string {
  const where = target === "session" ? ["SESSION", "NEW SCENE"] : ["ARRANGEMENT", START[start]];
  return [plural(tracks, "TRACK"), ...(range ? [`BARS ${barsLabel(range)}`] : []), ...where].join(" · ");
}

/** "4 WAV · 16 BARS" for a loop, "4 WAV · 192 BARS" for the song. */
export const dragSummary = (files: number, range: BeatRange | null, songBars: number): string => `${files} WAV · ${range ? lengthLabel(range).toUpperCase() : `${songBars} BARS`}`;
