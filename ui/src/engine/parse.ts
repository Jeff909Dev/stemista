// Parsers of every engine reply (shared/engine-api.ts): the engine is another program, so its JSON
// is checked at this boundary before the UI trusts it.

import { LAYOUTS, STEM_IDS, type Layout, type StemFile } from "@shared/contract";
import type {
  Analysis,
  BridgeHealth,
  ClipSet,
  GridCheck,
  Health,
  Job,
  JobDetail,
  JobsAdded,
  Key,
  KeyResult,
  KeyVote,
  LiveState,
  Render,
  SendResult,
  Settings,
  Song,
  TempoPoint,
} from "@shared/engine-api";
import { array, boolean, integer, nullable, number, object, oneOf, pair, range, string, withDefault, type Parser } from "../lib/parse";

const LAYOUT_VALUES = Object.keys(LAYOUTS).map(Number) as Layout[];

export const parseLayout: Parser<Layout> = oneOf(LAYOUT_VALUES);
export const parseQuality = oneOf(["fast", "best"] as const);
export const parseStem = oneOf(STEM_IDS);

export const parseKey = object<Key>({ root: range(0, 11), mode: oneOf(["major", "minor"] as const) });

export const parseBridgeHealth = object<BridgeHealth>({
  status: oneOf(["connected", "missing", "notInstalled", "incompatible"] as const),
  version: nullable(string),
  live: nullable(string),
  fix: nullable(string),
});

export const parseHealth = object<Health>({
  ok: oneOf([true] as const),
  version: string,
  models: object<Health["models"]>({ ready: boolean, missing: array(string) }),
  bridge: parseBridgeHealth,
});

export const parseLiveState = object<LiveState>({
  connected: boolean,
  tempo: nullable(number),
  sig: nullable(pair(integer, integer)),
  playing: boolean,
  songTime: nullable(number),
  key: nullable(parseKey),
  scaleMode: boolean,
  lastClipEnd: nullable(number),
});

export const parseSettings = object<Settings>({ layout: parseLayout, quality: parseQuality, stemsFolder: string });

export const parseJob = object<Job>({
  id: string,
  url: string,
  title: nullable(string),
  state: oneOf(["queued", "downloading", "separating", "analyzing", "ready", "failed", "canceled"] as const),
  progress: number,
  position: nullable(integer),
  error: nullable(string),
  songId: nullable(string),
  layout: parseLayout,
  quality: parseQuality,
  createdAt: string,
  detail: withDefault(nullable(object<JobDetail>({ label: string, progress: number })), null),
});

export const parseJobs = object<{ jobs: Job[] }>({ jobs: array(parseJob) });
/** An engine from before the playlists' limit says nothing of it: nothing stayed out. */
export const parseJobsAdded = object<JobsAdded>({ jobs: array(parseJob), leftOut: withDefault(integer, 0) });

export const parseStemFile = object<StemFile>({ stem: parseStem, file: string });

const parseKeyVote = object<KeyVote>({ stem: parseStem, key: parseKey, strength: number });

export const parseKeyResult = object<KeyResult>({
  key: parseKey,
  detected: parseKey,
  camelot: string,
  strength: number,
  confidence: oneOf(["high", "medium", "low"] as const),
  alternative: nullable(object<{ key: Key; strength: number }>({ key: parseKey, strength: number })),
  votes: array(parseKeyVote),
  chroma: array(number),
  override: nullable(parseKey),
});

export const parseAnalysis = object<Analysis>({
  bpm: number,
  beatsPerBar: oneOf([4] as const),
  beats: array(number),
  downbeats: array(number),
  firstDownbeatSec: number,
  preBars: integer,
  bars: integer,
  tempoCurve: array(object<TempoPoint>({ bar: number, bpm: number })),
  driftBpm: number,
  gridConfidence: number,
  key: parseKeyResult,
  freeBars: withDefault(array(pair(integer, integer)), []),
});

export const parseSong = object<Song>({
  id: string,
  title: string,
  url: string,
  durationSec: number,
  sampleRate: number,
  layout: parseLayout,
  quality: parseQuality,
  folder: string,
  source: string,
  stems: array(parseStemFile),
  analysis: parseAnalysis,
  splitSec: number,
  createdAt: string,
});

export const parseSongs = object<{ songs: Song[] }>({ songs: array(parseSong) });

export const parseGridCheck = object<GridCheck>({ bar: number, unlockedMs: array(number), lockedMs: array(number), maxLockedMs: number });

export const parseRender = object<Render>({
  id: string,
  bpm: number,
  shift: integer,
  method: oneOf(["print", "warp"] as const),
  firstBeat: number,
  beats: number,
  files: array(parseStemFile),
  warpMarkers: nullable(array(pair(number, number))),
  gridCheck: parseGridCheck,
});

export const parseClipSet = object<ClipSet>({ renderId: string, startBeat: number, endBeat: number, beats: number, bpm: number, files: array(parseStemFile) });

export const parseSendResult = object<SendResult>({ tracks: integer, clips: integer, locators: integer, unwarped: integer, startBeat: number });

export const parsePeaks = object<{ peaks: number[] }>({ peaks: array(number) });

export const parseOk = object<{ ok: true }>({ ok: oneOf([true] as const) });

/** Errors answer `{ error, fix? }`. */
export const parseErrorReply = object<{ error: string; fix: string | null }>({ error: string, fix: withDefault(nullable(string), null) });
