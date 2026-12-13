import type { Song } from "@shared/engine-api";
import { describe, expect, it } from "vitest";
import { findingOf, freeTempoText } from "./finding";
import { barRegion, barsLabel, drawRegion, gestureOf, hitRegion, lengthLabel, moveRegion, regionLabel, resizeRegion, snapUnit } from "./loop";
import { bandLabelX, beatAtX, centreOn, clampView, fitView, follow, FOLLOW_QUIET_MS, initialView, pan, rulerMarks, rulerStep, songExtent, spanLabel, xOfBeat, zoomAt, zoomStep } from "./view";
import { peakPoints, waveColumns } from "./waves";
import { LINE_PX, pinchFactor, wheelPx, wheelStepFactor, wheelZoomFactor } from "./zoom-input";

/** 192 bars with one pickup bar: beats -4 to 768. */
const E = songExtent({ analysis: { preBars: 1, bars: 192 } });

describe("the view", () => {
  it("spans the song from its pickup to its last bar", () => {
    expect(E).toEqual({ startBeat: -4, endBeat: 768 });
    expect(fitView(E)).toEqual({ startBeat: -4, beats: 772 });
  });
  it("opens a song on its first 32 bars, after a free-tempo intro when there is one", () => {
    expect(initialView(E, [])).toEqual({ startBeat: 0, beats: 128 });
    expect(initialView(E, [[1, 21], [180, 192]])).toEqual({ startBeat: 84, beats: 128 });
    expect(initialView(songExtent({ analysis: { preBars: 0, bars: 20 } }), [])).toEqual({ startBeat: 0, beats: 80 });
  });
  it("keeps between one bar and the whole song, inside the song", () => {
    expect(clampView({ startBeat: 100, beats: 1 }, E)).toEqual({ startBeat: 100, beats: 4 });
    expect(clampView({ startBeat: 700, beats: 200 }, E)).toEqual({ startBeat: 568, beats: 200 });
    expect(clampView({ startBeat: -50, beats: 10_000 }, E)).toEqual({ startBeat: -4, beats: 772 });
  });
  it("zooms around a point that stays where it is on screen", () => {
    const v = { startBeat: 128, beats: 64 };
    const z = zoomAt(v, 0.5, 144, E);
    expect(z).toEqual({ startBeat: 136, beats: 32 });
    expect((144 - z.startBeat) / z.beats).toBeCloseTo((144 - v.startBeat) / v.beats, 9);
    expect(zoomStep(v, 1, E)).toEqual({ startBeat: 144, beats: 32 });
    expect(zoomStep(v, -1, E)).toEqual({ startBeat: 96, beats: 128 });
    expect(zoomAt({ startBeat: 0, beats: 4 }, 0.5, 2, E).beats).toBe(4);
  });
  it("pans and centres inside the song", () => {
    expect(pan({ startBeat: 128, beats: 64 }, 32, E)).toEqual({ startBeat: 160, beats: 64 });
    expect(pan({ startBeat: 0, beats: 64 }, -100, E)).toEqual({ startBeat: -4, beats: 64 });
    expect(centreOn({ startBeat: 0, beats: 64 }, 400, E)).toEqual({ startBeat: 368, beats: 64 });
  });
  it("pages after the playhead, unless the producer moved the view in the last 3 s", () => {
    const v = { startBeat: 128, beats: 64 };
    expect(follow(v, 150, E, 10_000)).toBe(v);
    expect(follow(v, 193.5, E, 10_000)).toEqual({ startBeat: 192, beats: 64 });
    expect(follow(v, 193.5, E, FOLLOW_QUIET_MS - 1)).toBe(v);
  });
  it("maps beats to pixels and back", () => {
    const v = { startBeat: 128, beats: 64 };
    expect(beatAtX(v, 400, 800)).toBe(160);
    expect(xOfBeat(v, 160, 800)).toBe(400);
  });
  it("numbers the ruler every 1, 2, 4... bars by zoom, with beat ticks close up", () => {
    expect(rulerStep({ startBeat: 0, beats: 8 }, 800)).toBe(1);
    expect(rulerStep({ startBeat: 0, beats: 64 }, 800)).toBe(1);
    expect(rulerStep({ startBeat: 0, beats: 772 }, 800)).toBe(16);
    const close = rulerMarks({ startBeat: 128, beats: 8 }, 800);
    expect(close.bars.filter((b) => b.label).map((b) => b.bar)).toEqual([33, 34, 35]);
    expect(close.beats).toHaveLength(6);
    expect(rulerMarks({ startBeat: -4, beats: 772 }, 800).beats).toHaveLength(0);
  });
  it("says the span in bars", () => {
    expect([spanLabel(64), spanLabel(4), spanLabel(10)]).toEqual(["16 bars", "1 bar", "2½ bars"]);
  });
});

describe("loops drawn with the mouse", () => {
  it("snap to bars, or to beats under four bars on screen", () => {
    expect(snapUnit({ startBeat: 0, beats: 64 })).toBe(4);
    expect(snapUnit({ startBeat: 0, beats: 8 })).toBe(1);
  });
  it("draw from the unit the drag started in to the end of the unit it is in, either way", () => {
    expect(drawRegion(129, 190.5, 4, E)).toEqual({ startBeat: 128, endBeat: 192 });
    expect(drawRegion(190.5, 129, 4, E)).toEqual({ startBeat: 128, endBeat: 192 });
    expect(drawRegion(130, 130.2, 4, E)).toEqual({ startBeat: 128, endBeat: 132 });
    expect(drawRegion(130.5, 132.2, 1, E)).toEqual({ startBeat: 130, endBeat: 133 });
    expect(drawRegion(766, 900, 4, E)).toEqual({ startBeat: 764, endBeat: 768 });
  });
  it("resize by an edge, snapped, never past the other edge", () => {
    const r = { startBeat: 128, endBeat: 192 };
    expect(resizeRegion(r, "end", 201, 4, E)).toEqual({ startBeat: 128, endBeat: 200 });
    expect(resizeRegion(r, "start", 119, 4, E)).toEqual({ startBeat: 120, endBeat: 192 });
    expect(resizeRegion(r, "start", 300, 4, E)).toEqual({ startBeat: 188, endBeat: 192 });
  });
  it("move by their body in whole units, inside the song", () => {
    const r = { startBeat: 128, endBeat: 192 };
    expect(moveRegion(r, 17, 4, E)).toEqual({ startBeat: 144, endBeat: 208 });
    expect(moveRegion(r, 1000, 4, E)).toEqual({ startBeat: 704, endBeat: 768 });
    expect(moveRegion(r, -1000, 4, E)).toEqual({ startBeat: -4, endBeat: 60 });
  });
  it("take hold of an edge, the body or nothing", () => {
    const r = { startBeat: 128, endBeat: 192 };
    expect([hitRegion(r, 128.5, 1), hitRegion(r, 191.2, 1), hitRegion(r, 160, 1), hitRegion(r, 100, 1), hitRegion(null, 128, 1)]).toEqual(["start", "end", "body", null, null]);
  });
  it("tell a click from a drag, loop one bar on a double-click, and read out", () => {
    expect([gestureOf(2), gestureOf(-3.9), gestureOf(4), gestureOf(-30)]).toEqual(["click", "click", "drag", "drag"]);
    expect(barRegion(33)).toEqual({ startBeat: 128, endBeat: 132 });
    expect(regionLabel({ startBeat: 128, endBeat: 192 })).toBe("33–48 · 16 bars");
    expect(regionLabel({ startBeat: 129, endBeat: 131 })).toBe("33.2–33.3 · 2 beats");
  });
  it("name the bars they hold, first and last both in, as SEND LOOP and the locator do", () => {
    expect(barsLabel({ startBeat: 128, endBeat: 192 })).toBe("33–48");
    expect(barsLabel({ startBeat: 128, endBeat: 132 })).toBe("33");
    expect(barsLabel({ startBeat: 130, endBeat: 137 })).toBe("33.3–35.1");
    expect([lengthLabel({ startBeat: 128, endBeat: 192 }), lengthLabel({ startBeat: 0, endBeat: 4 }), lengthLabel({ startBeat: 130, endBeat: 137 }), lengthLabel({ startBeat: 1, endBeat: 2 })]).toEqual(["16 bars", "1 bar", "7 beats", "1 beat"]);
  });
});

describe("waveforms", () => {
  it("ask about 64 peaks a bar, from 2048 to 32768", () => {
    expect([peakPoints(772), peakPoints(64), peakPoints(8000)]).toEqual([12352, 2048, 32768]);
  });
  it("take the loudest peak of each column on a render's straight grid", () => {
    const src = { kind: "render" as const, peaks: [0, 0.2, 0.9, 0.1, 0.5, 0.4, 0.3, 1], firstBeat: -4, beats: 8 };
    expect(Array.from(waveColumns(src, { startBeat: -4, beats: 8 }, 4))).toEqual([0.2, 0.9, 0.5, 1].map((v) => Math.fround(v)));
    expect(Array.from(waveColumns(src, { startBeat: 8, beats: 4 }, 2))).toEqual([0, 0]);
  });
  it("go smoothly between two peaks when zoomed in past them", () => {
    const src = { kind: "render" as const, peaks: [0, 1], firstBeat: 0, beats: 2 };
    const cols = Array.from(waveColumns(src, { startBeat: 0, beats: 2 }, 8));
    expect(cols[0]).toBe(0);
    expect(cols[7]).toBe(1);
    expect(cols[3]).toBeGreaterThan(cols[2]!);
  });
});

const song = (over: Partial<Song["analysis"]>) =>
  ({
    analysis: {
      bpm: 124,
      tempoCurve: Array.from({ length: 32 }, (_, i) => ({ bar: i + 1, bpm: 124 })),
      key: { confidence: "high", override: null },
      ...over,
    },
  }) as unknown as Song;

describe("the finding", () => {
  it("names the engine's free-tempo bars: an intro, an outro, the middle, or several", () => {
    expect(freeTempoText(song({ bars: 220, freeBars: [[1, 21]] }))).toBe("Free-tempo intro, bars 1–21: the grid follows it");
    expect(freeTempoText(song({ bars: 220, freeBars: [[194, 220]] }))).toBe("Free-tempo outro, bars 194–220: the grid follows it");
    expect(freeTempoText(song({ bars: 220, freeBars: [[90, 98]] }))).toBe("Free tempo in bars 90–98: the grid follows it");
    expect(freeTempoText(song({ bars: 220, freeBars: [[1, 21], [194, 220]] }))).toBe("Free tempo in bars 1–21 and 194–220: the grid follows them");
    expect(freeTempoText(song({}))).toBeNull();
  });
  it("says the first thing to act on", () => {
    const check = { bar: 64, unlockedMs: [30, 34, 35, 33], lockedMs: [0.4, 0.6, 0.2, 0.5], maxLockedMs: 0.6 };
    const base = { check, renderFailed: null, rendering: false, tempoTarget: "live" as const };
    expect(findingOf({ ...base, song: song({}) })).toEqual({ text: "Locked to Live · worst beat 0.6 ms", tone: "ok" });
    expect(findingOf({ ...base, song: song({ key: { confidence: "low", override: null } as never }) }).text).toBe("Key confidence LOW: check it");
    expect(findingOf({ ...base, check: { ...check, maxLockedMs: 8 }, song: song({}) }).tone).toBe("bad");
    expect(findingOf({ ...base, renderFailed: "disk full", song: song({}) })).toEqual({ text: "Render failed: disk full", tone: "bad" });
    expect(findingOf({ ...base, check: null, rendering: true, song: song({}) }).text).toBe("Rendering on the grid…");
  });
});

describe("a FREE band's label", () => {
  it("sits in the first gap between the bar numbers that holds it, and only on a band of 40 px or more", () => {
    expect(bandLabelX(0, 39, [], 20)).toBeNull();
    expect(bandLabelX(10, 60, [], 20)).toBe(13);
    // "1" at 6..12 and "17" at 64..76 inside a band from 4 to 80: the gap between them.
    expect(bandLabelX(4, 80, [[6, 12], [64, 76]], 29)).toBe(15);
    // No gap wide enough: no label.
    expect(bandLabelX(4, 50, [[6, 12], [30, 40]], 29)).toBeNull();
    // A number that starts before the band still pushes the label right.
    expect(bandLabelX(703, 801, [[702, 720], [760, 778]], 29)).toBe(723);
    expect(bandLabelX(703, 801, [[702, 720], [745, 763]], 29)).toBe(766);
    expect(bandLabelX(703, 801, [[702, 720], [745, 780]], 29)).toBeNull();
  });
});

describe("wheel and pinch", () => {
  it("counts a wheel's delta in px: pixels as they come, lines at 16, pages at the lanes' width", () => {
    expect(wheelPx(-100, 0, 800)).toBe(-100);
    expect(wheelPx(-3, 1, 800)).toBe(-3 * LINE_PX);
    expect(wheelPx(1, 2, 800)).toBe(800);
    expect(wheelPx(Number.NaN, 0, 800)).toBe(0);
  });
  it("zooms at most ×½ or ×2 an event, in for a wheel up", () => {
    expect(wheelZoomFactor(0)).toBe(1);
    expect(wheelZoomFactor(-48)).toBeCloseTo(Math.exp(-0.48), 9);
    expect(wheelZoomFactor(-1000)).toBe(0.5);
    expect(wheelZoomFactor(1000)).toBe(2);
  });
  it("zooms with the plain wheel a gentle step an event: out for a wheel down, as in Live", () => {
    expect(wheelStepFactor(0)).toBe(1);
    // A mouse notch: 100 px in Chromium and 3 lines (48 px) in WebKit are held to ×1.25; WebKit's 40 px is ×1.22.
    expect(wheelStepFactor(100)).toBe(1.25);
    expect(wheelStepFactor(-100)).toBe(0.8);
    expect(wheelStepFactor(wheelPx(3, 1, 800))).toBe(1.25);
    expect(wheelStepFactor(40)).toBeCloseTo(Math.exp(0.2), 9);
    // A trackpad's small deltas: smooth, a little each.
    expect(wheelStepFactor(-4)).toBeCloseTo(Math.exp(-0.02), 9);
    expect(wheelStepFactor(-4)).toBeGreaterThan(0.97);
    // Gentler than ⌘ and the wheel for the same delta.
    expect(Math.abs(Math.log(wheelStepFactor(-30)))).toBeLessThan(Math.abs(Math.log(wheelZoomFactor(-30))));
    expect(wheelStepFactor(-1e6)).toBe(0.8);
    expect(wheelStepFactor(1e6)).toBe(1.25);
  });
  it("zooms a pinch by the ratio between successive scales: fingers apart zoom in", () => {
    expect(pinchFactor(1, 2)).toBe(0.5);
    expect(pinchFactor(2, 1)).toBe(2);
    expect(pinchFactor(1, 1.25)).toBeCloseTo(0.8, 9);
    expect(pinchFactor(1, 8)).toBe(0.5);
    expect(pinchFactor(1, 0)).toBe(1);
    expect(pinchFactor(0, 1)).toBe(1);
    expect(pinchFactor(1, Number.NaN)).toBe(1);
  });
});
