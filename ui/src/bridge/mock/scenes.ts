// The worlds the mock starts from, picked with `?scene=`. Each is a state the UI has a designed look
// for; `ready` is the approved mock-up.

import type { Health, Job, Key } from "@shared/engine-api";
import { DEFAULT_OPTIONS, savedUiOf, type Options } from "../../domain/options";
import type { World } from "./engine";
import { makeSong, STEMS_FOLDER, type SongSpec } from "./make";

export const SCENES = ["ready", "first-run", "processing", "failed", "six-stems", "bridge-missing", "low-confidence", "free-tempo", "stopped", "sending", "send-error", "loop-gone", "render-failed", "engine-off"] as const;
export type SceneName = (typeof SCENES)[number];

export type Scene = {
  world: World;
  transport: { bpm: number; sig: [number, number]; ppq: number; playing: boolean };
  savedUi: Record<string, unknown> | null;
  /** The player starts with this song's render loaded (as the plugin keeps it while its editor is closed). */
  player: { songId: string; launchAt: number; fromBeat: number; playing: boolean } | null;
};

const C_MIN: Key = { root: 0, mode: "minor" };

const CONNECTED: Health = {
  ok: true,
  version: "0.1.0",
  models: { ready: true, missing: [] },
  bridge: { status: "connected", version: "0.1.0", live: "12.3.2", fix: null },
};

const NIGHT_SHIFT: SongSpec = {
  id: "song-night-shift",
  title: "Night Shift (Extended Mix)",
  url: "https://www.youtube.com/watch?v=Qx7abcdf2",
  bpm: 123.62,
  bars: 192,
  key: { root: 9, mode: "minor" },
  layout: 4,
  strength: 0.93,
  alternative: { key: { root: 0, mode: "major" }, strength: 0.71 },
  splitSec: 48,
};

const CHORD_MEMORY: SongSpec = {
  id: "song-chord-memory",
  title: "Chord Memory (Piano Dub)",
  url: "https://www.youtube.com/watch?v=Cm4kd82hzq",
  bpm: 122.04,
  bars: 160,
  key: { root: 5, mode: "minor" },
  layout: 6,
  strength: 0.91,
  splitSec: 71,
};

const MOONLIGHT: SongSpec = {
  id: "song-moonlight",
  title: "Moonlight Rhapsody (Deep Mix)",
  url: "https://youtu.be/Mn8Lp0aw3e",
  bpm: 121.4,
  bars: 176,
  key: { root: 2, mode: "minor" },
  layout: 4,
  wander: 1.8,
  strength: 0.68,
  alternative: { key: { root: 5, mode: "major" }, strength: 0.64 },
  disagree: ["bass"],
  splitSec: 44,
};

/** A soul record with a drumless intro and fade-out, as a real soul record reports them: bars 1-21 and 194-220 are FREE. */
const FOOLS_PARADISE: SongSpec = {
  id: "song-fools-paradise",
  title: "Fool's Paradise (12\" Version)",
  url: "https://www.youtube.com/watch?v=Fp1986extnd",
  bpm: 117.4,
  bars: 220,
  key: { root: 4, mode: "minor" },
  layout: 4,
  strength: 0.92,
  freeBars: [
    [1, 21],
    [194, 220],
  ],
  splitSec: 63,
};

const AT = "2026-12-12T18:";
const job = (over: Partial<Job> & Pick<Job, "id" | "url" | "state">): Job => ({
  detail: null,
  title: null,
  progress: 0,
  position: null,
  error: null,
  songId: null,
  layout: 4,
  quality: "best",
  createdAt: `${AT}00:00Z`,
  ...over,
});

const readyJob = (spec: SongSpec, minute: number): Job =>
  job({ id: `job-${spec.id}`, url: spec.url, state: "ready", title: spec.title, progress: 1, songId: spec.id, layout: spec.layout, createdAt: `${AT}${String(minute).padStart(2, "0")}:00Z` });

/** The mock-up's queue: one ready, one splitting at 62 %, one waiting, one failed. */
const MOCKUP_JOBS: Job[] = [
  readyJob(NIGHT_SHIFT, 40),
  job({ id: "job-body", url: "https://www.youtube.com/watch?v=Bd5lang77u", state: "separating", title: "Body Language (Vocal Mix)", progress: 0.7, createdAt: `${AT}30:00Z` }),
  job({ id: "job-soulful", url: "https://www.youtube.com/watch?v=b2Lsun049k", state: "queued", title: "Soulful Sunday (Original Mix)", position: 1, createdAt: `${AT}20:00Z` }),
  job({ id: "job-warehouse", url: "https://www.youtube.com/watch?v=Wh9agetape", state: "failed", title: "Warehouse Tape (Live Set)", progress: 0.35, error: "This video is age-restricted and YouTube asks to sign in", createdAt: `${AT}10:00Z` }),
];

const world = (over: Partial<World> = {}): World => ({
  health: CONNECTED,
  live: { key: C_MIN, scaleMode: true, lastClipEnd: 512 },
  settings: { layout: 4, quality: "best", stemsFolder: STEMS_FOLDER },
  jobs: [],
  songs: [],
  down: null,
  sendFailure: null,
  renderFailure: null,
  sendHangs: false,
  clipFailure: null,
  clipHold: null,
  ...over,
});

const saved = (over: Partial<Options>) => savedUiOf({ ...DEFAULT_OPTIONS, ...over });

/** The loop the producer drew over bars 33 to 48, and the view around it: bars 29 to 52 (24 bars). */
const LOOP_33_48 = { startBeat: 128, endBeat: 192 };
const VIEW_29_52 = { startBeat: 112, beats: 96 };

/** At host beat 153.6 (39.2.3), launched on bar 33 from song bar 33 and looping bars 33 to 48. */
const PLAYING_LOOP = { transport: { bpm: 124, sig: [4, 4] as [number, number], ppq: 153.6, playing: true }, launchAt: 128, fromBeat: 128 };

export function buildScene(name: SceneName): Scene {
  const readyWorld = () => world({ jobs: MOCKUP_JOBS, songs: [makeSong(NIGHT_SHIFT)] });
  const readyScene = (w: World): Scene => ({
    world: w,
    transport: PLAYING_LOOP.transport,
    savedUi: saved({ songId: NIGHT_SHIFT.id, loop: true, loopRegion: LOOP_33_48, sendRange: "loop", view: VIEW_29_52 }),
    player: { songId: NIGHT_SHIFT.id, launchAt: PLAYING_LOOP.launchAt, fromBeat: PLAYING_LOOP.fromBeat, playing: true },
  });
  switch (name) {
    case "ready":
      return readyScene(readyWorld());
    case "sending":
      return readyScene({ ...readyWorld(), sendHangs: true });
    case "send-error":
      return readyScene({
        ...readyWorld(),
        sendFailure: { status: 502, error: "Live refused the new clips: Arrangement Record is on.", fix: "Turn Arrangement Record off in Live's transport bar, then send again." },
      });
    case "render-failed":
      return { ...readyScene({ ...readyWorld(), renderFailure: { status: 500, error: "No space left on the disk", fix: "Free some space, then try again." } }), player: null };
    case "engine-off":
      return { ...readyScene({ ...readyWorld(), down: { status: 503, error: "The engine does not answer on 127.0.0.1:9882.", fix: "Close the plug-in window and open it again." } }), player: null };
    case "first-run":
      return { world: world(), transport: { bpm: 124, sig: [4, 4], ppq: 0, playing: false }, savedUi: null, player: null };
    case "processing":
      return {
        world: world({
          jobs: [
            job({ id: "job-p1", url: "https://www.youtube.com/watch?v=Kp2newone1", state: "downloading", progress: 0.4, createdAt: `${AT}50:00Z` }),
            job({ id: "job-p2", url: "https://www.youtube.com/watch?v=Bd5lang77u", state: "separating", title: "Body Language (Vocal Mix)", progress: 0, detail: { label: "MODEL 577 / 913 MB", progress: 0.632 }, createdAt: `${AT}40:00Z` }),
            job({ id: "job-p3", url: "https://www.youtube.com/watch?v=b2Lsun049k", state: "analyzing", title: "Soulful Sunday (Original Mix)", progress: 0.5, createdAt: `${AT}30:00Z` }),
            job({ id: "job-p4", url: "https://youtu.be/Qq81jacktx", state: "queued", title: "Jack Your Body (Dub)", position: 1, createdAt: `${AT}20:00Z` }),
            job({ id: "job-p5", url: "https://www.youtube.com/shorts/Zt0shortz9", state: "queued", position: 2, createdAt: `${AT}10:00Z` }),
          ],
        }),
        transport: { bpm: 124, sig: [4, 4], ppq: 64, playing: true },
        savedUi: null,
        player: null,
      };
    case "failed":
      return {
        world: world({
          jobs: [
            job({ id: "job-f1", url: "https://www.youtube.com/watch?v=Wh9agetape", state: "failed", title: "Warehouse Tape (Live Set)", progress: 0.35, error: "This video is age-restricted and YouTube asks to sign in", createdAt: `${AT}50:00Z` }),
            job({ id: "job-f2", url: "https://www.youtube.com/watch?v=Pv7private", state: "failed", progress: 0.2, error: "This video is private", createdAt: `${AT}45:00Z` }),
            job({ id: "job-f3", url: "https://youtu.be/Gn3goneaway", state: "failed", title: "Acid Rain (Unreleased Dub)", progress: 0.3, error: "This video is unavailable", createdAt: `${AT}44:00Z` }),
            job({ id: "job-f4", url: "https://www.youtube.com/watch?v=Om2memory66", state: "failed", title: "Marathon Mix 2025 (3 h Live Recording)", progress: 0.5, error: "Out of memory while splitting", createdAt: `${AT}42:00Z` }),
            readyJob(NIGHT_SHIFT, 30),
          ],
          songs: [makeSong(NIGHT_SHIFT)],
        }),
        transport: { bpm: 124, sig: [4, 4], ppq: 64, playing: false },
        savedUi: saved({ songId: NIGHT_SHIFT.id }),
        player: null,
      };
    case "six-stems":
      return {
        world: world({ settings: { layout: 6, quality: "best", stemsFolder: STEMS_FOLDER }, jobs: [readyJob(CHORD_MEMORY, 50), readyJob(NIGHT_SHIFT, 30)], songs: [makeSong(CHORD_MEMORY), makeSong(NIGHT_SHIFT)] }),
        transport: { bpm: 124, sig: [4, 4], ppq: 70.25, playing: true },
        savedUi: saved({ songId: CHORD_MEMORY.id, view: { startBeat: 48, beats: 96 }, sendOff: ["guitar"] }),
        player: { songId: CHORD_MEMORY.id, launchAt: 64, fromBeat: 64, playing: true },
      };
    case "bridge-missing":
      return {
        world: world({
          health: {
            ...CONNECTED,
            bridge: { status: "missing", version: null, live: null, fix: "Open Live 12 and pick StemistaBridge as a Control Surface in Settings › Link, Tempo & MIDI." },
          },
          live: { key: null, scaleMode: false, lastClipEnd: null },
          jobs: MOCKUP_JOBS,
          songs: [makeSong(NIGHT_SHIFT)],
        }),
        transport: { bpm: 124, sig: [4, 4], ppq: 0, playing: false },
        savedUi: saved({ songId: NIGHT_SHIFT.id, manualKey: { root: 2, mode: "minor" } }),
        player: null,
      };
    case "low-confidence":
      return {
        world: world({ jobs: [readyJob(MOONLIGHT, 50), ...MOCKUP_JOBS], songs: [makeSong(MOONLIGHT), makeSong(NIGHT_SHIFT)] }),
        transport: { bpm: 124, sig: [4, 4], ppq: 0, playing: false },
        savedUi: saved({ songId: MOONLIGHT.id }),
        player: null,
      };
    case "free-tempo":
      return {
        world: world({ jobs: [readyJob(FOOLS_PARADISE, 50), ...MOCKUP_JOBS.slice(1)], songs: [makeSong(FOOLS_PARADISE), makeSong(NIGHT_SHIFT)] }),
        transport: { bpm: 124, sig: [4, 4], ppq: 0, playing: false },
        savedUi: saved({ songId: FOOLS_PARADISE.id }),
        player: null,
      };
    case "loop-gone":
      // A set saved with SEND LOOP and no loop drawn: both ways out take the song.
      return {
        world: readyWorld(),
        transport: { bpm: 124, sig: [4, 4], ppq: 128, playing: false },
        savedUi: saved({ songId: NIGHT_SHIFT.id, sendRange: "loop", view: VIEW_29_52 }),
        player: null,
      };
    case "stopped":
      return {
        world: readyWorld(),
        transport: { bpm: 124, sig: [4, 4], ppq: 128, playing: false },
        savedUi: saved({ songId: NIGHT_SHIFT.id, loop: true, loopRegion: LOOP_33_48, sendRange: "loop", view: VIEW_29_52 }),
        player: null,
      };
  }
}
