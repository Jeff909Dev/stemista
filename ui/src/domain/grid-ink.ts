/**
 * The color of a LOCKED grid error: what a listener hears. Signalsmith softens a kick's attack by about
 * ±1 ms (p95) on real drums, and a flam is not audible below a few milliseconds, so up to 2 ms reads as
 * locked, 2 to 5 ms as neutral, and only above 5 ms as an audible flam (engine
 * measurements of 2026-12-12).
 */
export function lockedInk(ms: number): string {
  const a = Math.abs(ms);
  if (a <= 2) return "var(--st-ok)";
  if (a <= 5) return "var(--st-soft)";
  return "var(--st-bad)";
}
