import {
  EVENT_STATE,
  EVENT_TRANSPORT,
  NATIVE_COMMAND,
  STEM_IDS,
  type Command,
  type CommandName,
  type CommandResult,
  type Level,
  type PlayerState,
  type PluginState,
  type StemId,
  type StemMix,
  type TransportTick,
} from "@shared/contract";
import { array, boolean, integer, nullable, number, object, oneOf, pair, parse, ParseError, string, withDefault, type Parser } from "../lib/parse";
import type { HostHover, Plugin, PluginEventMap, PluginEventName, Unsubscribe } from "./types";

/**
 * JUCE 8 WebBrowserComponent protocol, the one Stepista verified against the pinned JUCE clone:
 * - JS -> C++: emit `__juce__invoke` {name, params, resultId}; the native function registered with
 *   `withNativeFunction(name)` gets `params`.
 * - C++ -> JS: its `complete(result)` arrives as `__juce__complete` {promiseId, result} with
 *   promiseId === resultId.
 * - Events from `emitEventIfBrowserIsVisible(id, payload)` arrive through
 *   `backend.addEventListener(id, fn)`.
 */
export type JuceBackend = {
  addEventListener: (eventId: string, fn: (payload: unknown) => void) => unknown;
  removeEventListener: (handle: unknown) => void;
  emitEvent: (eventId: string, payload: unknown) => void;
};

export type JuceGlobal = { backend?: JuceBackend; initialisationData?: Record<string, unknown> };

type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const DEFAULT_TIMEOUT_MS = 5000;
/**
 * How long a command may take before the UI stops waiting. `engine` covers C++ starting the engine
 * (up to 60 s) and a render or a send (the bridge builds tracks on Live's main thread); a load reads
 * and resamples every stem.
 */
const TIMEOUT_MS: Partial<Record<CommandName, number>> = { engine: 185_000, "stems.load": 60_000 };

const EVENT_IDS: Record<PluginEventName, string> = { state: EVENT_STATE, transport: EVENT_TRANSPORT };

/** The plugin's optional mouse-position event (its contract's EVENT_HOVER). */
export const EVENT_HOVER = "st_hover";
/** The mouse came over the native drag strip (its contract's EVENT_STRIP). */
export const EVENT_STRIP = "st_strip";

/** A text of the WebView's initialisation data, which JUCE hands over as a list of values; null when it is not there. */
export function initialText(data: Record<string, unknown> | undefined, key: string): string | null {
  const value = data?.[key];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first ? first : null;
}

/** The plugin's build ("0.1.0 (12) · 3f2a9c1"), or null outside it. */
export const initialBuild = (data: Record<string, unknown> | undefined): string | null => initialText(data, "pluginBuild");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const record: Parser<Record<string, unknown>> = (v, path) => {
  if (!isRecord(v)) throw new ParseError(path, "an object");
  return v;
};

/** A record keyed by stem ids: unknown keys drop, each known one is parsed. */
function byStem<T>(p: Parser<T>): Parser<Partial<Record<StemId, T>>> {
  return (v, path) => {
    const r = record(v, path);
    const out: Partial<Record<StemId, T>> = {};
    for (const stem of STEM_IDS) if (r[stem] !== undefined) out[stem] = p(r[stem], `${path}.${stem}`);
    return out;
  };
}

const LAUNCH = ["now", "beat", "bar"] as const;
const parseLoop = nullable(object<{ startBeat: number; endBeat: number }>({ startBeat: number, endBeat: number }));

export const parseTransportTick = object<TransportTick>({
  bpm: number,
  sig: pair(integer, integer),
  ppq: number,
  barStartPpq: number,
  playing: boolean,
  sampleRate: number,
  source: oneOf(["host", "internal"] as const),
  songBeat: nullable(number),
  levels: withDefault(byStem(object<Level>({ peak: number, rms: number })), {}),
});

export const parsePlayerState = object<PlayerState>({
  songId: string,
  renderId: string,
  bpm: number,
  firstBeat: number,
  stems: array(oneOf(STEM_IDS)),
  loading: boolean,
  status: oneOf(["stopped", "armed", "playing"] as const),
  launch: oneOf(LAUNCH),
  loop: parseLoop,
  // A plugin built before FOLLOW LIVE does not say it: nothing follows.
  follow: withDefault(nullable(object<{ fromBeat: number }>({ fromBeat: number })), null),
  mix: withDefault(byStem(object<StemMix>({ mute: boolean, solo: boolean, gainDb: number })), {}),
  speed: number,
  error: nullable(string),
});

export const parsePluginState = object<PluginState>({
  engineStarting: boolean,
  player: nullable(parsePlayerState),
  savedUi: nullable(record),
  build: withDefault(string, ""),
});

/** The C++ side is another program: check the result's shape, and the data the command carries, before trusting it. */
export function parseCommandResult<C extends CommandName>(name: C, raw: unknown): CommandResult<C> {
  if (!isRecord(raw) || typeof raw.ok !== "boolean") return { ok: false, error: "The plugin sent a malformed result" };
  if (!raw.ok) return { ok: false, error: typeof raw.error === "string" ? raw.error : "Unknown plugin error" };
  if (name !== "engine") return { ok: true } as CommandResult<C>;
  if (!Number.isInteger(raw.status)) return { ok: false, error: "The plugin sent an engine reply without a status" };
  return { ok: true, status: raw.status as number, json: raw.json ?? null } as CommandResult<C>;
}

/** Event payload guards: drop what cannot be drawn instead of crashing the view. */
const EVENT_PARSERS: { [E in PluginEventName]: Parser<PluginEventMap[E]> } = {
  state: parsePluginState,
  transport: parseTransportTick,
};

export function createJucePlugin(
  juce: JuceGlobal & { backend: JuceBackend },
  timers: Timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as number) },
): Plugin {
  const { backend } = juce;
  const pending = new Map<number, (raw: unknown) => void>();
  const handles: unknown[] = [];
  let nextId = 0;

  const completion = backend.addEventListener("__juce__complete", (payload) => {
    if (!isRecord(payload) || typeof payload.promiseId !== "number") return;
    const resolve = pending.get(payload.promiseId);
    if (!resolve) return;
    pending.delete(payload.promiseId);
    resolve(payload.result);
  });

  function send<C extends Command>(cmd: C): Promise<CommandResult<C["type"]>> {
    const resultId = nextId++;
    return new Promise((resolve) => {
      const timeout = timers.setTimeout(
        () => {
          if (!pending.delete(resultId)) return;
          resolve({ ok: false, error: `The plugin did not answer ${cmd.type}` });
        },
        TIMEOUT_MS[cmd.type] ?? DEFAULT_TIMEOUT_MS,
      );
      pending.set(resultId, (raw) => {
        timers.clearTimeout(timeout);
        resolve(parseCommandResult(cmd.type as C["type"], raw));
      });
      backend.emitEvent("__juce__invoke", { name: NATIVE_COMMAND, params: [cmd], resultId });
    });
  }

  function on<E extends PluginEventName>(event: E, listener: (payload: PluginEventMap[E]) => void): Unsubscribe {
    const parser = EVENT_PARSERS[event] as Parser<PluginEventMap[E]>;
    const handle = backend.addEventListener(EVENT_IDS[event], (payload) => {
      const parsed = parse(parser, payload, event);
      if (parsed.ok) listener(parsed.value);
    });
    handles.push(handle);
    return () => backend.removeEventListener(handle);
  }

  function onHover(listener: (at: HostHover) => void): Unsubscribe {
    const handle = backend.addEventListener(EVENT_HOVER, (p) => {
      if (p === null) listener(null);
      else if (isRecord(p) && typeof p.x === "number" && typeof p.y === "number") listener({ x: p.x, y: p.y });
    });
    handles.push(handle);
    return () => backend.removeEventListener(handle);
  }

  function onStrip(listener: () => void): Unsubscribe {
    const handle = backend.addEventListener(EVENT_STRIP, () => listener());
    handles.push(handle);
    return () => backend.removeEventListener(handle);
  }

  function dispose() {
    backend.removeEventListener(completion);
    handles.splice(0).forEach((h) => backend.removeEventListener(h));
    pending.clear();
  }

  return { kind: "juce", hostless: /standalone/i.test(initialText(juce.initialisationData, "wrapper") ?? ""), send, on, onHover, onStrip, dispose };
}
