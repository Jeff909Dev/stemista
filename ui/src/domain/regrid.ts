// What the producer set on a song, moved to its grid after a fix. ÷2 and ×2 on the tempo count the same
// music in half or twice the beats, so a loop keeps the music it holds. BEAT 1 moves the bar lines, and
// what sits on them moves along: the numbers stay. Either way, all of it stays inside the song.

import type { Song } from "@shared/engine-api";
import { makeBeatToSec, makeSecToBeat } from "./grid";
import type { Region } from "./loop";
import type { Kept } from "./options";
import { songExtent } from "./view";

export type Regrid = {
  /** The song counts other beats now, so a render of the grid before is not of this one. */
  recounted: boolean;
  region(r: Region): Region;
  kept(k: Kept): Kept;
};

export function regrid(before: Pick<Song, "analysis">, after: Pick<Song, "analysis">): Regrid {
  const e = songExtent(after);
  const recounted = before.analysis.beats.length !== after.analysis.beats.length;
  const toSec = makeBeatToSec(before.analysis);
  const toBeat = makeSecToBeat(after.analysis);
  const at = (beat: number) => (recounted ? toBeat(toSec(beat)) : beat);
  const inside = (beat: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(at(beat))));
  const region = (r: Region): Region => {
    const startBeat = inside(r.startBeat, e.startBeat, e.endBeat - 1);
    return { startBeat, endBeat: inside(r.endBeat, startBeat + 1, e.endBeat) };
  };
  return {
    recounted,
    region,
    kept: (k) => ({
      ...k,
      loopRegion: k.loopRegion && region(k.loopRegion),
      view: k.view && { startBeat: at(k.view.startBeat), beats: at(k.view.startBeat + k.view.beats) - at(k.view.startBeat) },
      cueBeat: k.cueBeat === null ? null : inside(k.cueBeat, e.startBeat, e.endBeat - 1),
    }),
  };
}
