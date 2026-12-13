/**
 * The numbers of the lanes' wheel and pinch, whatever engine sends them. A plain vertical wheel zooms,
 * as in Live (down, toward you, zooms out), a step at a time; ⌘ or Ctrl with the wheel zooms faster,
 * as a trackpad pinch does in Chromium and Firefox, which turn it into a
 * trackpad pinch into a wheel with ctrlKey; WebKit (Live's WKWebView on the Mac) sends its own
 * gesturestart / gesturechange / gestureend, whose `scale` counts from 1 at the gesture's start. A
 * wheel's deltas come in pixels, lines or pages (deltaMode 0, 1, 2).
 */

/** One line of a wheel in DOM_DELTA_LINE mode, CSS px: what browsers scroll for one. */
export const LINE_PX = 16;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * A wheel delta in CSS px: pixels as they come, lines at LINE_PX each, pages at `pagePx` (the lanes'
 * width), so a mouse wheel that counts in lines zooms and pans as far as a trackpad's pixels do.
 */
export function wheelPx(delta: number, mode: number, pagePx: number): number {
  if (!Number.isFinite(delta)) return 0;
  if (mode === 1) return delta * LINE_PX;
  if (mode === 2) return delta * pagePx;
  return delta;
}

/** The span's factor for ⌘ or Ctrl and the wheel, from its vertical delta in px: under 1 zooms in; at most ×½ or ×2 an event. */
export const wheelZoomFactor = (dyPx: number): number => clamp(Math.exp(dyPx * 0.01), 0.5, 2);

/** The plain wheel's largest step either way: ×1.25 out, ×0.8 in. */
export const WHEEL_STEP = 1.25;

/**
 * The span's factor for the plain wheel, from its vertical delta in px: half as steep as ⌘'s and held
 * to one step an event, so a mouse notch (about 100 px in Chromium, 40 px or 3 lines in WebKit) is one
 * step of ×1.22 to ×1.25 and a trackpad's small deltas zoom smoothly. Down (a positive delta) zooms out.
 */
export const wheelStepFactor = (dyPx: number): number => clamp(Math.exp(dyPx * 0.005), 1 / WHEEL_STEP, WHEEL_STEP);

/**
 * The span's factor between two successive scales of a WebKit pinch: fingers apart (the scale grows)
 * zoom in. At most ×½ or ×2 an event; 1 for a scale that is not a positive number.
 */
export function pinchFactor(prev: number, scale: number): number {
  if (!(prev > 0) || !(scale > 0) || !Number.isFinite(prev) || !Number.isFinite(scale)) return 1;
  return clamp(prev / scale, 0.5, 2);
}
