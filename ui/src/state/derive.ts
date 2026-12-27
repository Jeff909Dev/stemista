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

/**
 * The tempo the stems are rendered at to be heard and dragged: Live's, since the player follows Live
 * and a WAV dropped in the set lands on Live's grid. TEMPO on SONG is the send's: it sets Live to the
 * song's tempo, and from then on the stems play at it. The song's own while Live's is not known, and in
 * the Standalone, which has no host to follow.
 */
export function playBpmOf(s: State, song: Song | null = songOf(s)): number | null {
  if (!song) return null;
  return (s.hostless ? null : targetBpm("live", hostBpmOf(s), song)) ?? targetBpmOf(s, song);
}

/** The tempo SEND TO LIVE will set Live to, when it is not the one Live has; null when it leaves Live's alone. */
export function setsLiveTo(s: State): number | null {
  const song = songOf(s);
  const host = hostBpmOf(s);
  if (!song || s.options.tempoTarget !== "song") return null;
  const bpm = targetBpm("song", host, song);
  return bpm !== null && (host === null || Math.abs(bpm - host) >= 0.005) ? bpm : null;
}

/** The render the song on screen needs now, and its identity; null when something it needs is missing. */
export function wantedRender(s: State): { song: Song; request: RenderRequest; key: string } | null {
  const song = songOf(s);
  const plan = keyPlanOf(s, song);
  const bpm = playBpmOf(s, song);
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
 * are cut with SEND LOOP; or why nothing can go yet (no song, no render, the loop not cut or being cut,
 * the cut failed). The native drag starts on the mouse press, so the files must be known before it.
 */
export type DragSource =
  | { status: "ready"; files: StemFile[]; range: BeatRange | null }
  | { status: "none"; why: "song" | "render" }
  | { status: "uncut" | "cutting"; range: BeatRange }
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
  const range = { startBeat: request.startBeat, endBeat: request.endBeat };
  if (c.status === "ready" && c.key === key) return { status: "ready", files: c.set.files, range };
  if (c.status === "failed" && c.key === key) return { status: "failed", error: c.error };
  return { status: c.status === "cutting" && c.key === key ? "cutting" : "uncut", range };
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

/** The solos that count for the song on screen: one on a stem it lacks waits for the songs that have it. */
export function soloOf(s: State): StemId[] {
  const song = songOf(s);
  return song ? s.options.solo.filter((stem) => song.stems.some((f) => f.stem === stem)) : s.options.solo;
}

/** The stems of some song sound now, or are about to. */
export const isSounding = (s: State): boolean => !!s.plugin?.player && s.plugin.player.status !== "stopped";

/** The stems of the song on screen do. */
export const isSoundingHere = (s: State): boolean => isSounding(s) && s.plugin?.player?.songId === s.options.songId;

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
