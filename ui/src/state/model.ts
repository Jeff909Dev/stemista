import type { PluginState, TransportTick } from "@shared/contract";
import type { ClipSet, Health, Job, LiveState, Render, SendRequest, SendResult, Settings, Song } from "@shared/engine-api";
import type { EngineError } from "../engine/client";
import type { Region } from "../domain/loop";
import { DEFAULT_OPTIONS, type Options } from "../domain/options";

/** Something read from the engine: not answered yet, answered, or failed (the last value is kept). */
export type Remote<T> = { status: "pending" } | { status: "ok"; value: T } | { status: "failed"; error: EngineError; last: T | null };

export const valueOf = <T>(r: Remote<T>): T | null => (r.status === "ok" ? r.value : r.status === "failed" ? r.last : null);

/**
 * The render request for the song on screen: waiting out the debounce, at the engine, or failed.
 * `key` names the request (lock.ts renderKey).
 */
export type RenderState =
  | { status: "idle" }
  | { status: "waiting"; key: string }
  | { status: "rendering"; key: string }
  | { status: "done"; key: string }
  | { status: "failed"; key: string; error: EngineError };

/** The render last handed to the plugin with stems.load: what plays, drags and shows its grid check. */
export type Loaded = { songId: string; key: string; render: Render };

/**
 * The loop cut from the render for DRAG with SEND LOOP (POST /songs/{id}/clips): not asked for ("idle"),
 * at the engine ("cutting"), in, or failed. `key` names the request (derive.ts clipKey);
 * DRAG and the lane grips drag only a ClipSet whose key is the current request's.
 */
export type ClipsState =
  | { status: "idle" }
  | { status: "cutting"; key: string }
  | { status: "ready"; key: string; set: ClipSet }
  | { status: "failed"; key: string; error: EngineError };

export type SendState =
  | { status: "idle" }
  | { status: "sending"; request: SendRequest }
  | { status: "sent"; request: SendRequest; result: SendResult }
  | { status: "failed"; error: EngineError };

/** The transport's slow reading: what the render and the readouts need, not the 30 Hz position. */
export type HostReading = { bpm: number; sig: [number, number]; playing: boolean };

export type State = {
  /** The plugin's last st_state; null until the first one. */
  plugin: PluginState | null;
  /** The options came back from the Live set (or the defaults): only then are they saved. */
  hydrated: boolean;
  /** The Standalone: no host, so the song's own tempo can be played as well as sent. */
  hostless: boolean;
  options: Options;
  /** The song beat playback starts from, set by a click on the ruler or a lane; null: the bar at the view's left edge. Not saved. */
  cueBeat: number | null;
  /** The loop the last one drawn replaced: one click brings it back. Not saved. */
  lastLoop: Region | null;
  health: Remote<Health>;
  live: Remote<LiveState>;
  settings: Remote<Settings>;
  /** Newest first. */
  jobs: Remote<Job[]>;
  songs: Record<string, Song>;
  /** GET /songs answered once. */
  songsLoaded: boolean;
  host: HostReading | null;
  render: RenderState;
  loaded: Loaded | null;
  /** GET /songs/{id}/peaks, by peaksKey: the source stems' before a render, then each render's. */
  peaks: Record<string, number[]>;
  /** The links field: what the last links failed with, or how many songs of a long playlist stayed out. */
  links: { adding: boolean; error: EngineError | null; leftOut: number };
  clips: ClipsState;
  /** The pointer or the focus is at a way out (the send row, a lane's head): the loop is cut then. */
  reaching: boolean;
  send: SendState;
  /** A grid or key fix in flight, and why the last one failed. */
  fixing: { busy: boolean; error: EngineError | null };
};

export const initialState: State = {
  plugin: null,
  hydrated: false,
  hostless: false,
  options: DEFAULT_OPTIONS,
  cueBeat: null,
  lastLoop: null,
  health: { status: "pending" },
  live: { status: "pending" },
  settings: { status: "pending" },
  jobs: { status: "pending" },
  songs: {},
  songsLoaded: false,
  host: null,
  render: { status: "idle" },
  loaded: null,
  peaks: {},
  links: { adding: false, error: null, leftOut: 0 },
  clips: { status: "idle" },
  reaching: false,
  send: { status: "idle" },
  fixing: { busy: false, error: null },
};

/** Where a stem's peaks are kept: the render's file when `renderId` is given, else the source stem's. */
export const peaksKey = (songId: string, stem: string, renderId: string | null): string => `${songId}/${stem}/${renderId ?? "source"}`;

export type Store<S> = {
  get(): S;
  set(change: Partial<S> | ((s: S) => Partial<S>)): void;
  subscribe(fn: () => void): () => void;
};

export function createStore<S extends object>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(change) {
      const patch = typeof change === "function" ? change(state) : change;
      if (Object.entries(patch).every(([k, v]) => Object.is(state[k as keyof S], v))) return;
      state = { ...state, ...patch };
      listeners.forEach((fn) => fn());
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/** The latest st_transport, kept apart so the 30 Hz ticks only redraw what follows the playhead. */
export type TransportStore = { get(): TransportTick | null; set(t: TransportTick): void; subscribe(fn: () => void): () => void };

export function createTransportStore(): TransportStore {
  let tick: TransportTick | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => tick,
    set(t) {
      tick = t;
      listeners.forEach((fn) => fn());
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
