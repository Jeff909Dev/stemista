import { describe, expect, it } from "vitest";
import { lockedInk } from "./grid-ink";

describe("lockedInk", () => {
  it("reads up to 2 ms as locked, 2–5 ms as neutral and above 5 ms as an audible flam", () => {
    expect(lockedInk(0.3)).toBe("var(--st-ok)");
    expect(lockedInk(2)).toBe("var(--st-ok)");
    expect(lockedInk(2.3)).toBe("var(--st-soft)");
    expect(lockedInk(-4.9)).toBe("var(--st-soft)");
    expect(lockedInk(5.1)).toBe("var(--st-bad)");
  });
});
