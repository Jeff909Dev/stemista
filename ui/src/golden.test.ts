// The golden fixtures (shared/golden/*.json): each file pins one rule that two sides implement. The
// engine (Python) runs key-shift and camelot, the plugin (C++) runs launch; here the UI runs its own
// key rules and the mock StemPlayer runs launch (and FOLLOW LIVE), so a change on one side fails until
// the other matches. shared/golden/engine/ holds one example of each engine type: the UI parses the
// ones it reads and builds the ones it sends in the same shape.

import type { LaunchQuantize } from "@shared/contract";
import type { Key } from "@shared/engine-api";
import camelotGolden from "@shared/golden/camelot.json";
import keyShiftGolden from "@shared/golden/key-shift.json";
import clipRequestGolden from "@shared/golden/engine/ClipRequest.json";
import clipSetGolden from "@shared/golden/engine/ClipSet.json";
import launchGolden from "@shared/golden/launch.json";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createMockPlayer, followBeat, launchBeat, songBeatAt } from "./bridge/mock/player";
import { camelot, keyLabel, keyShift } from "./domain/keys";
import { parseClipSet } from "./engine/parse";
import { parse } from "./lib/parse";
import { DEFAULT_OPTIONS } from "./domain/options";
import { clipRequest } from "./state/derive";
import { initialState, type State } from "./state/model";

const asKey = (k: { root: number; mode: string }): Key => ({ root: k.root, mode: k.mode === "major" ? "major" : "minor" });

const RUNNERS = ["camelot", "key-shift", "launch"];

describe("golden fixtures", () => {
  it("every file in shared/golden has a runner here, and every runner a file", () => {
    const dir = fileURLToPath(new URL("../../shared/golden/", import.meta.url));
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.replace(/\.json$/, ""))
      .sort();
    expect(files).toEqual(RUNNERS);
  });

  describe("camelot.json (src/domain/keys.ts)", () => {
    it("holds all 24 keys", () => expect(camelotGolden.cases).toHaveLength(24));
    for (const c of camelotGolden.cases) {
      const key = asKey(c.input);
      it(`${c.output.label} is ${c.output.camelot}`, () => {
        expect(camelot(key)).toBe(c.output.camelot);
        expect(keyLabel(key)).toBe(c.output.label);
      });
    }
  });

  describe("key-shift.json (src/domain/keys.ts)", () => {
    for (const c of keyShiftGolden.cases)
      it(c.name, () => {
        expect(keyShift(asKey(c.input.source), asKey(c.input.target))).toBe(c.output);
      });
  });

  describe("launch.json (src/bridge/mock/player.ts)", () => {
    for (const c of launchGolden.launch) {
      const { ppq, launch, beatsPerBar } = c.input;
      it(`launch ${launch} at ppq ${ppq} in ${beatsPerBar}/4 sounds at ${c.output}`, () => {
        expect(launchBeat(ppq, launch as LaunchQuantize, beatsPerBar)).toBeCloseTo(c.output, 9);
      });
    }
    for (const c of launchGolden.position) {
      const { hostBeat, launchBeat: at, fromBeat, loop } = c.input;
      it(`host beat ${hostBeat}, launched at ${at} from ${fromBeat}${loop ? ` looping ${loop.startBeat}-${loop.endBeat}` : ""}: ${c.output}`, () => {
        const got = songBeatAt(hostBeat, at, fromBeat, loop);
        if (c.output === null) expect(got).toBeNull();
        else expect(got).toBeCloseTo(c.output, 9);
      });
    }
    for (const c of launchGolden.follow) {
      const { ppq, barStartPpq, fromBeat } = c.input;
      const loop = ("loop" in c.input ? c.input.loop : null) ?? null;
      it(`follow from ${fromBeat}: Live starts at ppq ${ppq} in the bar at ${barStartPpq}${loop ? ` looping ${loop.startBeat}-${loop.endBeat}` : ""}: ${c.output}`, () => {
        expect(followBeat(ppq, barStartPpq, fromBeat, loop)).toBeCloseTo(c.output, 9);
      });
    }
  });

  describe("launch.json followPosition (the mock StemPlayer after a FOLLOW LIVE start)", () => {
    for (const c of launchGolden.followPosition) {
      const { startPpq, barStartPpq, fromBeat, hostBeat } = c.input;
      const loop = ("loop" in c.input ? c.input.loop : null) ?? null;
      it(`follow from ${fromBeat}, started at ppq ${startPpq} in the bar at ${barStartPpq}${loop ? `, looping ${loop.startBeat}-${loop.endBeat}` : ""}: host beat ${hostBeat} plays ${c.output}`, () => {
        const player = createMockPlayer(() => {});
        player.load({ type: "stems.load", songId: "s", renderId: "r", bpm: 124, firstBeat: -4, files: [{ stem: "bass", file: "/b.wav" }] });
        player.loaded("r");
        player.loop(loop);
        player.follow({ fromBeat });
        player.followStart(barStartPpq);
        expect(player.tick(startPpq, 124)).toBeCloseTo(fromBeat + (startPpq - barStartPpq), 9);
        expect(player.tick(hostBeat, 124)).toBeCloseTo(c.output, 9);
      });
    }
  });

  describe("engine/ClipSet.json and ClipRequest.json (src/engine/parse.ts, src/state/derive.ts)", () => {
    it("ClipSet parses whole, in its stems' order", () => {
      expect(parse(parseClipSet, clipSetGolden)).toEqual({ ok: true, value: clipSetGolden });
      expect(parse(parseClipSet, { ...clipSetGolden, files: [{ stem: "kazoo", file: "/k.wav" }] }).ok).toBe(false);
    });
    it("the UI asks for the loop on screen in ClipRequest's shape", () => {
      const files = clipRequestGolden.stems.map((stem) => ({ stem, file: `/r/${stem}.wav` }));
      const s = {
        ...initialState,
        options: { ...DEFAULT_OPTIONS, songId: "song", sendRange: "loop", loopRegion: { startBeat: clipRequestGolden.startBeat, endBeat: clipRequestGolden.endBeat } },
        loaded: { songId: "song", key: "k", render: { id: clipRequestGolden.renderId, files } },
      } as unknown as State;
      expect(clipRequest(s)).toEqual(clipRequestGolden);
    });
  });
});
