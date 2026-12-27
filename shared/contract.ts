// Stemista plugin contract: the JS <-> C++ seam (docs/design.md). plugin/src/bridge/Contract.{h,cpp}
// mirrors these shapes by hand: any change here is a change to both sides in the same commit.
//
// Transport: one JUCE native function and three events.
//   JS -> C++   window.__JUCE__ native function "st_command"(cmd: Command) -> Promise<CommandResult>
//   C++ -> JS   event "st_state"      payload PluginState    (whole, on ui.ready and whenever it changes)
//   C++ -> JS   event "st_transport"  payload TransportTick  (30 Hz while the editor is open)
//   C++ -> JS   event "st_hover"      payload HostHover      (where the mouse is, while the plugin window is not key)
//   C++ -> JS   event "st_strip"      payload null           (the mouse came over the native drag strip)
//
// The engine (stemista-engine, HTTP on 127.0.0.1:9882) owns jobs, songs, renders and settings; its
// API and types are shared/engine-api.ts. The UI reaches it only through the `engine` command, and
// Live only through the engine.

export const NATIVE_COMMAND = "st_command";
export const EVENT_STATE = "st_state";
export const EVENT_TRANSPORT = "st_transport";
export const EVENT_HOVER = "st_hover";
export const EVENT_STRIP = "st_strip";

export const ENGINE_PORT = 9882;

// ---------------------------------------------------------------------------------------------
// Stems

export const STEM_IDS = ["vocals", "drums", "bass", "piano", "guitar", "other"] as const;
export type StemId = (typeof STEM_IDS)[number];

/** The stems of each layout, in lane order. */
export const LAYOUTS = {
  4: ["vocals", "drums", "bass", "other"],
  6: ["vocals", "drums", "bass", "piano", "guitar", "other"],
} as const satisfies Record<number, readonly StemId[]>;
export type Layout = keyof typeof LAYOUTS;

/** Lane colors, the family's role colors. */
export const STEM_COLORS: Record<StemId, string> = {
  vocals: "#ff8fd0",
  drums: "#ff6b81",
  bass: "#8b93ff",
  piano: "#93c5fd",
  guitar: "#b8f05a",
  other: "#d8b4fe",
};

/** Stems that transpose with the key; DRUMS only with PITCH DRUMS on. */
export const PITCHED_STEMS: readonly StemId[] = ["vocals", "bass", "piano", "guitar", "other"];

// ---------------------------------------------------------------------------------------------
// Commands: JS -> C++. Every command resolves, never rejects.

export type EngineMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** When an armed start sounds: at once, on the host's next beat, or on its next bar line. */
export type LaunchQuantize = "now" | "beat" | "bar";

/** One chip of the native drag strip: dragging it drops `file` into Live. Every `file` of a command is an
 * absolute path; one that starts with "~/" is in the user's home. A null `file` is still to be made (a loop
 * is cut as the mouse comes, st_strip): its chip shows, and drags once a drag.set says where it is. */
export type DragItem = { id: string; file: string | null; label: string };

export type StemFile = { stem: StemId; file: string };

export type Command =
  /** The page is up: C++ answers ok and sends a whole PluginState (savedUi included). */
  | { type: "ui.ready" }
  /**
   * The engine's HTTP reply to `method path` with `body` as JSON, done on a background thread. When
   * GET /health fails, C++ starts the engine first (PluginState.engineStarting meanwhile).
   */
  | { type: "engine"; method: EngineMethod; path: string; body?: unknown }
  /**
   * Loads a render into StemPlayer: every file is rendered at `bpm`, and file sample 0 is song beat
   * `firstBeat` (a bar line, <= 0). Read and resampled to the host rate off the audio thread. A load
   * while playing swaps at the same song beat with a 10 ms crossfade.
   */
  | { type: "stems.load"; songId: string; renderId: string; bpm: number; firstBeat: number; files: StemFile[] }
  | { type: "stems.unload" }
  /** Arms a start: song beat `fromBeat` sounds at the host's next `launch` boundary. */
  | { type: "stems.play"; fromBeat: number; launch: LaunchQuantize }
  | { type: "stems.stop" }
  /** Per-stem mix for playback. Fields left out keep their value. */
  | { type: "stems.mix"; stem: StemId; mute?: boolean; solo?: boolean; gainDb?: number }
  /** A song region that playback wraps inside, or null for none. */
  | { type: "stems.loop"; loop: { startBeat: number; endBeat: number } | null }
  /**
   * FOLLOW LIVE. While set, the player follows the host's transport: on the host's first playing
   * sample (at ppq p, in the bar that starts at barStartPpq) song beat fromBeat + (p - barStartPpq)
   * sounds at once, with no launch quantize, whatever played before; from then on host beat h plays
   * song beat fromBeat + (h - barStartPpq) wherever the host goes, before its start point too (Live's
   * loop brace or a jump back plays the earlier bars, as if the song lay on Live's timeline; silent
   * only outside the render), wrapped by the song loop; when the host stops, the player stops (5 ms fade). The UI sends it again whenever the start mark moves (the loop's start with LOOP
   * on). null: only stems.play starts the player (a host start re-arms on the next bar, as before).
   * Kept in the plugin's state with the Live set, so it works with the editor closed.
   */
  | { type: "stems.follow"; follow: { fromBeat: number } | null }
  /** The native drag strip shows these chips, in this order. */
  | { type: "drag.set"; items: DragItem[] }
  /** Starts a native drag of these files, as the lane grips and the send bar's DRAG do. */
  | { type: "drag.start"; files: string[] }
  /** Stored in the plugin's state, saved with the Live set, and handed back as PluginState.savedUi. */
  | { type: "state.save"; ui: Record<string, unknown> }
  /** Shows the file or folder in Finder. */
  | { type: "reveal"; file: string };

export type CommandName = Command["type"];

/** What a success carries beside `ok`, for the commands that answer with fields. */
export type CommandData = {
  /** The engine's HTTP status and its body parsed (null when it is not JSON). */
  engine: { status: number; json: unknown };
};

/** `{ ok: true, ...fields }` or `{ ok: false, error }`. */
export type CommandResult<C extends CommandName = CommandName> =
  | ({ ok: true } & (C extends keyof CommandData ? CommandData[C] : unknown))
  | { ok: false; error: string };

// ---------------------------------------------------------------------------------------------
// Events: C++ -> JS.

/** In dBFS, rounded to 0.1 dB; a stem under -60 dB is left out of `levels`. */
export type Level = { peak: number; rms: number };

/**
 * st_hover: WebKit gives a page no mouse moves while its window is not the key one (the user works in Live,
 * then points at the plugin), so C++ says where the mouse is, in the page's CSS pixels, for tooltips
 * and for the loop cut as the mouse comes to a way out; null when it left the page. Sent at most every 30 ms, and only while the window is not key.
 */
export type HostHover = { x: number; y: number } | null;

/** The host's transport and the player's position, at 30 Hz. Beats are quarter notes; bar 1 starts at ppq 0. */
export type TransportTick = {
  bpm: number;
  /** Numerator and denominator: [4, 4]. */
  sig: [number, number];
  ppq: number;
  /** Where the bar the playhead is in starts. */
  barStartPpq: number;
  playing: boolean;
  /** The host's sample rate; 0 while there is no audio device. */
  sampleRate: number;
  /** The host's playhead, or the plugin's own clock while the host is stopped. */
  source: "host" | "internal";
  /** The song beat StemPlayer plays now, or null when it is silent. */
  songBeat: number | null;
  /** How loud each stem played since the last tick; absent stems were silent. */
  levels: Partial<Record<StemId, Level>>;
};

export type StemMix = { mute: boolean; solo: boolean; gainDb: number };

/**
 * songId ... stems describe the latest stems.load. While it loads, or when it failed (`error`), the player
 * plays the render it held before, if any.
 */
export type PlayerState = {
  songId: string;
  renderId: string;
  /** The tempo the loaded render was made at. */
  bpm: number;
  firstBeat: number;
  stems: StemId[];
  /** Still reading or resampling the files. */
  loading: boolean;
  /** "armed": waiting for its launch boundary (what played before goes on until then). */
  status: "stopped" | "armed" | "playing";
  launch: LaunchQuantize;
  loop: { startBeat: number; endBeat: number } | null;
  /** The latest stems.follow. */
  follow: { fromBeat: number } | null;
  mix: Partial<Record<StemId, StemMix>>;
  /** hostBpm / bpm while a new render is pending; 1 when they match. */
  speed: number;
  /** Why the last load failed, when it did. */
  error: string | null;
};

export type PluginState = {
  /** C++ is starting the engine: an `engine` command waits for it. */
  engineStarting: boolean;
  player: PlayerState | null;
  /** What the UI last sent with state.save, from the Live set; null in a new instance. */
  savedUi: Record<string, unknown> | null;
  /** The build: version and git hash, for the header's tooltip. */
  build: string;
};

// ---------------------------------------------------------------------------------------------
// StemistaBridge, the Remote Script inside Live (plugin/bridge/StemistaBridge/__init__.py): the
// engine talks to it, never the UI or the plugin. TCP 127.0.0.1:9881, one JSON object per line.

export const BRIDGE_PORT = 9881;
export const BRIDGE_PROTOCOL = 1;
/** The oldest bridge the engine works with; an older one that answers hello is "incompatible". */
export const BRIDGE_VERSION = "0.1.0";
