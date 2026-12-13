import { currentRender, songOf } from "../../state/derive";
import type { State } from "../../state/model";

export type Status = { text: string; ink: string; dot: string; failed?: string };

/** What the player does with the song on screen, in the words beside PLAY. */
export function playerStatus(s: State): Status {
  const song = songOf(s);
  const player = s.plugin?.player ?? null;
  const ours = !!player && player.songId === song?.id && !!currentRender(s);
  const grey = { ink: "var(--st-label)", dot: "var(--st-led-off)" };
  if (!song) return { text: "NO SONG", ...grey };
  if (s.render.status === "failed") return { text: "RENDER FAILED", ink: "var(--st-bad)", dot: "var(--st-bad)", failed: s.render.error.message };
  if (!ours) return { text: s.render.status === "waiting" || s.render.status === "rendering" ? "RENDERING" : "NOT LOADED", ...grey };
  if (player.error) return { text: "LOAD FAILED", ink: "var(--st-bad)", dot: "var(--st-bad)", failed: player.error };
  // A render loading, or a start armed, lets what plays go on: the words follow what is heard.
  // Teal: locked to the set. Amber is the playhead's and SEND TO LIVE's alone.
  if (player.status === "playing") return { text: "IN SYNC", ink: "var(--foreground)", dot: "var(--st-ok)" };
  if (player.loading) return { text: "LOADING", ...grey };
  if (player.status === "armed") return { text: `ARMED · ${player.launch.toUpperCase()}`, ink: "var(--foreground)", dot: "var(--foreground)" };
  return { text: "STOPPED", ...grey };
}
