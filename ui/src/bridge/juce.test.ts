import type { PluginState, TransportTick } from "@shared/contract";
import { describe, expect, it } from "vitest";
import { createJucePlugin, initialBuild, parseCommandResult, type JuceBackend } from "./juce";
import type { HostHover } from "./types";

function fakeBackend() {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const emitted: { id: string; payload: unknown }[] = [];
  const backend: JuceBackend = {
    addEventListener(id, fn) {
      if (!listeners.has(id)) listeners.set(id, new Set());
      listeners.get(id)!.add(fn);
      return [id, fn];
    },
    removeEventListener(handle) {
      const [id, fn] = handle as [string, (p: unknown) => void];
      listeners.get(id)?.delete(fn);
    },
    emitEvent: (id, payload) => emitted.push({ id, payload }),
  };
  const fire = (id: string, payload: unknown) => listeners.get(id)?.forEach((fn) => fn(payload));
  return { backend, emitted, fire };
}

const TICK: TransportTick = { bpm: 124, sig: [4, 4], ppq: 8, barStartPpq: 8, playing: true, sampleRate: 48000, source: "host", songBeat: 3.5, levels: { vocals: { peak: -6, rms: -12 } } };

describe("JUCE bridge", () => {
  it("invokes st_command and resolves with the matching completion, the engine's status and body", async () => {
    const { backend, emitted, fire } = fakeBackend();
    const plugin = createJucePlugin({ backend });
    const pending = plugin.send({ type: "engine", method: "GET", path: "/health" });
    expect(emitted[0]).toEqual({ id: "__juce__invoke", payload: { name: "st_command", params: [{ type: "engine", method: "GET", path: "/health" }], resultId: 0 } });
    fire("__juce__complete", { promiseId: 0, result: { ok: true, status: 200, json: { ok: true } } });
    expect(await pending).toEqual({ ok: true, status: 200, json: { ok: true } });
  });

  it("never rejects: a silent plugin times out, a malformed result is an error", async () => {
    const { backend } = fakeBackend();
    const later: (() => void)[] = [];
    const plugin = createJucePlugin({ backend }, { setTimeout: (fn) => later.push(fn), clearTimeout: () => {} });
    const pending = plugin.send({ type: "stems.stop" });
    later.forEach((fn) => fn());
    expect(await pending).toEqual({ ok: false, error: "The plugin did not answer stems.stop" });
    expect(parseCommandResult("engine", { ok: true })).toMatchObject({ ok: false });
    expect(parseCommandResult("stems.play", "nope")).toMatchObject({ ok: false });
    expect(parseCommandResult("stems.play", { ok: false, error: "No stems" })).toEqual({ ok: false, error: "No stems" });
  });

  it("delivers st_state and st_transport that parse, and drops the rest", () => {
    const { backend, fire } = fakeBackend();
    const plugin = createJucePlugin({ backend });
    const ticks: TransportTick[] = [];
    const states: PluginState[] = [];
    plugin.on("transport", (t) => ticks.push(t));
    plugin.on("state", (s) => states.push(s));
    fire("st_transport", TICK);
    fire("st_transport", { ...TICK, bpm: "fast" });
    fire("st_state", { engineStarting: false, player: null, savedUi: null, build: "0.1.0 (12) · abc" });
    fire("st_state", { engineStarting: "yes" });
    expect(ticks).toEqual([TICK]);
    expect(states).toEqual([{ engineStarting: false, player: null, savedUi: null, build: "0.1.0 (12) · abc" }]);
    plugin.dispose();
    fire("st_transport", TICK);
    expect(ticks).toHaveLength(1);
  });

  it("says when the mouse comes over the drag strip (st_strip)", () => {
    const { backend, fire } = fakeBackend();
    const plugin = createJucePlugin({ backend });
    let times = 0;
    plugin.onStrip?.(() => times++);
    fire("st_strip", null);
    expect(times).toBe(1);
  });

  it("passes st_hover points and null on, and drops anything else", () => {
    const { backend, fire } = fakeBackend();
    const plugin = createJucePlugin({ backend });
    const seen: HostHover[] = [];
    plugin.onHover?.((at) => seen.push(at));
    fire("st_hover", { x: 10, y: 20 });
    fire("st_hover", { x: "a" });
    fire("st_hover", null);
    expect(seen).toEqual([{ x: 10, y: 20 }, null]);
  });

  it("reads the plugin's build from the initialisation data", () => {
    expect(initialBuild({ pluginBuild: ["0.1.0 (12) · 3f2a9c1"] })).toBe("0.1.0 (12) · 3f2a9c1");
    expect(initialBuild({ pluginBuild: "0.1.0 (3) · abc" })).toBe("0.1.0 (3) · abc");
    expect(initialBuild(undefined)).toBeNull();
  });
});
