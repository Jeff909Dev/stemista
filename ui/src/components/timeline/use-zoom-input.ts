import { useEffect, useRef, type RefObject } from "react";
import { beatAtX, fitView, type Extent, type View } from "../../domain/view";
import { pinchFactor, wheelPx, wheelStepFactor, wheelZoomFactor } from "../../domain/zoom-input";

type Actions = { zoomAround: (factor: number, anchor: number) => void; panBy: (deltaBeats: number) => void };
/** WebKit's GestureEvent, which TypeScript's DOM does not know: a pinch's scale since its start, and where. */
type Pinch = Event & { scale?: unknown; clientX?: unknown; clientY?: unknown };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Wheel and pinch over the overview, the ruler and the lanes (all inside `grid`):
 *  - the wheel zooms around the pointer, a gentle step a notch (down zooms out, as in Live);
 *  - ⌘ or Ctrl and the wheel zoom around it faster; Chromium sends a trackpad pinch the same way;
 *  - a pinch in WebKit (Live's WKWebView) comes as gesturestart / gesturechange / gestureend, not as a
 *    wheel: it zooms by the ratio between successive scales, around where the pointer last was;
 *  - a sideways wheel, or Shift and the wheel, pans.
 * Over the overview the pointer's beat is the whole song's, kept inside the view. Deltas in lines or
 * pages count in px (wheelPx). The listeners are not passive: preventDefault keeps the page from
 * zooming or scrolling instead.
 */
export function useZoomInput(grid: RefObject<HTMLElement | null>, view: View, extent: Extent, actions: Actions) {
  const now = useRef({ view, extent });
  useEffect(() => {
    now.current = { view, extent };
  });

  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    let pointer: { x: number; y: number } | null = null;
    let scale = 1;
    let pinching = false;

    const surfaceRect = () => {
      const r = el.querySelector<HTMLElement>("[data-timeline-surface]")?.getBoundingClientRect();
      return r && r.width > 0 ? r : null;
    };
    /** The beat a zoom keeps in place, under the pointer at (x, y); the view's centre when nothing says where. */
    const anchorAt = (at: { x: number; y: number } | null): number | null => {
      const { view: v, extent: e } = now.current;
      if (!at) return v.startBeat + v.beats / 2;
      const o = el.querySelector<HTMLElement>("[data-overview]")?.getBoundingClientRect();
      if (o && o.width > 0 && at.x >= o.left && at.x <= o.right && at.y >= o.top && at.y <= o.bottom) {
        const whole = fitView(e);
        return clamp(whole.startBeat + ((at.x - o.left) / o.width) * whole.beats, v.startBeat, v.startBeat + v.beats);
      }
      const r = surfaceRect();
      return r ? beatAtX(v, clamp(at.x - r.left, 0, r.width), r.width) : null;
    };

    const onPointer = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
    };

    const onWheel = (e: WheelEvent) => {
      const r = surfaceRect();
      if (!r) return;
      pointer = { x: e.clientX, y: e.clientY };
      const v = now.current.view;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        // A WebKit that sent a pinch both ways would zoom twice: the gesture's events win.
        if (pinching) return;
        const anchor = anchorAt(pointer);
        if (anchor !== null) actions.zoomAround(wheelZoomFactor(wheelPx(e.deltaY, e.deltaMode, r.width)), anchor);
        return;
      }
      const dx = wheelPx(e.deltaX, e.deltaMode, r.width);
      const dy = wheelPx(e.deltaY, e.deltaMode, r.width);
      const sideways = Math.abs(dx) > Math.abs(dy);
      if (!sideways && !e.shiftKey) {
        if (!dy) return;
        e.preventDefault();
        if (pinching) return;
        const anchor = anchorAt(pointer);
        if (anchor !== null) actions.zoomAround(wheelStepFactor(dy), anchor);
        return;
      }
      const d = sideways ? dx : dy;
      if (!d) return;
      e.preventDefault();
      actions.panBy((d / r.width) * v.beats);
    };

    const where = (e: Pinch) => pointer ?? (finite(e.clientX) && finite(e.clientY) ? { x: e.clientX, y: e.clientY } : null);
    const onGestureStart = (e: Pinch) => {
      e.preventDefault();
      pinching = true;
      scale = finite(e.scale) && e.scale > 0 ? e.scale : 1;
    };
    const onGestureChange = (e: Pinch) => {
      e.preventDefault();
      if (!finite(e.scale) || e.scale <= 0) return;
      const factor = pinchFactor(scale, e.scale);
      scale = e.scale;
      const anchor = anchorAt(where(e));
      if (factor !== 1 && anchor !== null) actions.zoomAround(factor, anchor);
    };
    const onGestureEnd = (e: Pinch) => {
      e.preventDefault();
      pinching = false;
      scale = 1;
    };

    el.addEventListener("pointermove", onPointer, { passive: true });
    el.addEventListener("pointerdown", onPointer, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart, { passive: false });
    el.addEventListener("gesturechange", onGestureChange, { passive: false });
    el.addEventListener("gestureend", onGestureEnd, { passive: false });
    return () => {
      el.removeEventListener("pointermove", onPointer);
      el.removeEventListener("pointerdown", onPointer);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("gestureend", onGestureEnd);
    };
  }, [grid, actions]);
}
