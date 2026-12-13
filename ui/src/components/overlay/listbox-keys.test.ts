import { describe, expect, it } from "vitest";
import { listboxKey, typeahead } from "./listbox-keys";

const list = { columns: [5] };
// The role menu: Drums (9) | Music (9) | Bass + Vocal + FX (5).
const grid = { columns: [9, 9, 5] };

describe("listbox keyboard model", () => {
  it("walks a list with wrap, Home and End", () => {
    expect(listboxKey("ArrowDown", 0, list)).toEqual({ kind: "move", index: 1 });
    expect(listboxKey("ArrowDown", 4, list)).toEqual({ kind: "move", index: 0 });
    expect(listboxKey("ArrowUp", 0, list)).toEqual({ kind: "move", index: 4 });
    expect(listboxKey("Home", 3, list)).toEqual({ kind: "move", index: 0 });
    expect(listboxKey("End", 1, list)).toEqual({ kind: "move", index: 4 });
    expect(listboxKey("ArrowRight", 1, list)).toEqual({ kind: "none" });
  });

  it("closes on Escape and ignores other keys", () => {
    expect(listboxKey("Escape", 2, list)).toEqual({ kind: "close" });
    expect(listboxKey("Tab", 2, list)).toEqual({ kind: "none" });
    expect(listboxKey("Escape", 0, { columns: [] })).toEqual({ kind: "close" });
  });

  it("jumps between columns at the same row, clamped to a shorter column", () => {
    expect(listboxKey("ArrowRight", 2, grid)).toEqual({ kind: "move", index: 11 });
    expect(listboxKey("ArrowRight", 17, grid)).toEqual({ kind: "move", index: 22 });
    expect(listboxKey("ArrowRight", 20, grid)).toEqual({ kind: "move", index: 2 });
    expect(listboxKey("ArrowLeft", 0, grid)).toEqual({ kind: "move", index: 18 });
    // Down from the bottom of Drums continues at the top of Music.
    expect(listboxKey("ArrowDown", 8, grid)).toEqual({ kind: "move", index: 9 });
  });

  it("types ahead from the current option, wrapping", () => {
    const labels = ["KICK", "DRUMS", "HATS", "KEYS", "BASS"];
    expect(typeahead(labels, 0, "k")).toBe(3);
    expect(typeahead(labels, 3, "k")).toBe(0);
    expect(typeahead(labels, 0, "ba")).toBe(4);
    expect(typeahead(labels, 0, "z")).toBe(-1);
  });
});
