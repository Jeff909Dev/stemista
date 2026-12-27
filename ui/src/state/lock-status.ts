// The lock row's one word: whether what plays sits on Live's grid now, and what to do when it does not.

import type { GridCheck } from "@shared/engine-api";
import { lockedInk } from "../domain/grid-ink";
import { currentRender, playBpmOf, songOf } from "./derive";
import type { State } from "./model";

export type LockStatus = {
  word: "NO SONG" | "NO TEMPO" | "RENDERING" | "LOADING" | "FAILED" | "OFF GRID" | "LOCKED";
  tone: "idle" | "ok" | "bad";
  /** The engine or the plug-in is at work on it. */
  busy: boolean;
  /** Why it failed; RETRY tries again. */
  error: string | null;
  /** The render's measured grid, when there is one. */
  check: GridCheck | null;
};

export function lockStatus(s: State): LockStatus {
  const song = songOf(s);
  const render = currentRender(s);
  const check = render?.gridCheck ?? null;
  const player = s.plugin?.player ?? null;
  const ours = !!player && !!render && player.songId === song?.id;
  const tone = check ? "ok" : "idle";
  if (!song) return { word: "NO SONG", tone: "idle", busy: false, error: null, check: null };
  if (s.render.status === "failed") return { word: "FAILED", tone: "bad", busy: false, error: [s.render.error.message, s.render.error.fix].filter(Boolean).join(" "), check };
  if (ours && player.error) return { word: "FAILED", tone: "bad", busy: false, error: player.error, check };
  if (s.render.status === "waiting" || s.render.status === "rendering") return { word: "RENDERING", tone, busy: true, error: null, check };
  if (playBpmOf(s, song) === null) return { word: "NO TEMPO", tone: "idle", busy: false, error: null, check };
  if (!check || !ours || player.loading) return { word: "LOADING", tone, busy: true, error: null, check };
  if (lockedInk(check.maxLockedMs) === "var(--st-bad)") return { word: "OFF GRID", tone: "bad", busy: false, error: null, check };
  return { word: "LOCKED", tone: "ok", busy: false, error: null, check };
}
