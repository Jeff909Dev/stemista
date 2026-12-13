// What the screen shows, computed from the state: the song on screen, the key and tempo it plays at,
// the render it needs, the view and the start mark, what DRAG drags and whether SEND TO LIVE can go.

import type { StemFile, StemId } from "@shared/contract";
import type { BeatRange, BridgeHealth, ClipRequest, LiveState, RenderRequest, Song } from "@shared/engine-api";
import type { EngineError } from "../engine/client";
import { freeBars } from "../domain/finding";
import { BEATS_PER_BAR } from "../domain/grid";
import { liveKey, planKey, playbackRender, renderKey, sendStems, targetBpm, type KeyPlan } from "../domain/lock";
import { clampView, initialView, songExtent, type View } from "../domain/view";
import { valueOf, type State } from "./model";

export const songOf = (s: State): Song | null => (s.options.songId ? (s.songs[s.options.songId] ?? null) : null);

export const liveOf = (s: State): LiveState | null => valueOf(s.live);

export const bridgeOf = (s: State): BridgeHealth | null => valueOf(s.health)?.bridge ?? null;

export const bridgeConnected = (s: State): boolean => bridgeOf(s)?.status === "connected" && !!liveOf(s)?.connected;

export function keyPlanOf(s: State, song: Song | null = songOf(s)): KeyPlan | null {
  return song ? planKey(song.analysis.key.key, s.options, bridgeConnected(s) ? liveOf(s) : null) : null;
}

/** Live's tempo as the plugin reports it, else as the bridge reads it. */
export const hostBpmOf = (s: State): number | null => s.host?.bpm ?? liveOf(s)?.tempo ?? null;

export const targetBpmOf = (s: State, song: Song | null = songOf(s)): number | null => (song ? targetBpm(s.options.tempoTarget, hostBpmOf(s), song) : null);

/** The render the song on screen needs now, and its identity; null when something it needs is missing. */
export function wantedRender(s: State): { song: Song; request: RenderRequest; key: string } | null {
  const song = songOf(s);
  const plan = keyPlanOf(s, song);
  const bpm = targetBpmOf(s, song);
  if (!song || !plan || bpm === null || !s.hydrated) return null;
  const request = playbackRender(song, bpm, plan, s.options);
  return { song, request, key: renderKey(song, request) };
}

/** The render the plugin plays for the song on screen: the last one loaded, until the next arrives. */
export const currentRender = (s: State) => (s.loaded && s.loaded.songId === s.options.songId ? s.loaded.render : null);

/** The view as it stands: the saved one inside the song, or where a song opens (its first 32 bars). */
export function viewOf(s: State): View {
  const song = songOf(s);
  if (!song) return { startBeat: 0, beats: 64 };
  const e = songExtent(song);
  return s.options.view ? clampView(s.options.view, e) : initialView(e, freeBars(song));
}

/**
 * The start mark, where PLAY and FOLLOW LIVE start: the loop's start with LOOP on, else the mark a
 * click on the ruler or a lane set, else the bar at the view's left edge.
 */
export function startMark(s: State): number {
  if (s.options.loop && s.options.loopRegion) return s.options.loopRegion.startBeat;
  if (s.cueBeat !== null) return s.cueBeat;
  return Math.ceil(viewOf(s).startBeat / BEATS_PER_BAR - 1e-9) * BEATS_PER_BAR;
}

/** What both ways out take: the loop drawn on the ruler with SEND LOOP, else null, the whole song. */
export const sendRangeOf = (s: State): BeatRange | null => (s.options.sendRange === "loop" && s.options.loopRegion ? s.options.loopRegion : null);

/** SEND LOOP chosen while no loop is drawn (another song came on screen): both ways out take the song, and say so. */
export const loopMissing = (s: State): boolean => s.options.sendRange === "loop" && !s.options.loopRegion;

/**
 * The clips DRAG needs with SEND LOOP: the loop cut from the render the plugin plays, for every stem of
 * it, so a lane grip drags its stem's clip whatever its send LED says (DRAG takes the LEDs that are
 * on). Null with SEND SONG, and before a render.
 */
export function clipRequest(s: State): ClipRequest | null {
  const range = sendRangeOf(s);
  const render = currentRender(s);
  if (!range || !render) return null;
  return { renderId: render.id, startBeat: range.startBeat, endBeat: range.endBeat, stems: render.files.map((f) => f.stem) };
}

/** The identity of a clip request: the same key is the same files. */
export const clipKey = (songId: string, r: ClipRequest): string => JSON.stringify([songId, r.renderId, r.startBeat, r.endBeat, r.stems]);

/**
 * What the lane grips and DRAG drag now: the render's WAVs with SEND SONG, the loop's clips once they
 * are cut with SEND LOOP; or why nothing can go (no song, no render yet, the loop being cut, the cut
 * failed). The native drag starts on the mouse press, so the files must be known before it.
 */
export type DragSource =
  | { status: "ready"; files: StemFile[]; range: BeatRange | null }
  | { status: "none"; why: "song" | "render" }
  | { status: "cutting" }
  | { status: "failed"; error: EngineError };

export function dragSource(s: State): DragSource {
  const song = songOf(s);
  if (!song) return { status: "none", why: "song" };
  const render = currentRender(s);
  if (!render) return { status: "none", why: "render" };
  const request = clipRequest(s);
  if (!request) return { status: "ready", files: render.files, range: null };
  const key = clipKey(song.id, request);
  const c = s.clips;
  if (c.status === "ready" && c.key === key) return { status: "ready", files: c.set.files, range: { startBeat: request.startBeat, endBeat: request.endBeat } };
  if (c.status === "failed" && c.key === key) return { status: "failed", error: c.error };
  return { status: "cutting" };
}

/** DRAG's files: what the grips drag, of the stems the send LED keeps on; none until they are known. */
export function dragFiles(s: State): StemFile[] {
  const song = songOf(s);
  const src = dragSource(s);
  if (!song || src.status !== "ready") return [];
  const on = sendStems(song, s.options.sendOff);
  return src.files.filter((f) => on.includes(f.stem));
}

/** A stem sounds unless muted, and while any stem is soloed, only the soloed ones do. */
export function audible(stem: StemId, mute: readonly StemId[], solo: readonly StemId[]): boolean {
  return !mute.includes(stem) && (solo.length === 0 || solo.includes(stem));
}

/** Why SEND TO LIVE cannot go now, in the button's words; null when it can. */
export function sendBlock(s: State): string | null {
  const song = songOf(s);
  if (!song) return "NO SONG";
  if (!bridgeConnected(s)) return "NO BRIDGE";
  if (targetBpmOf(s, song) === null) return "NO TEMPO";
  if (!sendStems(song, s.options.sendOff).length) return "NO STEMS ON";
  if (s.send.status === "sending") return "SENDING";
  return null;
}

export { liveKey };
