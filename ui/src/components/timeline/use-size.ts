import { useEffect, useState, type RefObject } from "react";

/**
 * An element's CSS size, kept as it changes (ResizeObserver; where there is none, as in jsdom, the
 * size read once). The canvases redraw from it, never by reading layout while they paint.
 */
export function useSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setSize((s) => (s.width === r.width && s.height === r.height ? s : { width: r.width, height: r.height }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

/** A canvas sized to its box at the screen's pixel density: its 2D context, or null where there is none (jsdom). */
export function prepareCanvas(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = (() => {
    try {
      return canvas.getContext("2d");
    } catch {
      return null;
    }
  })();
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

/**
 * The pointer's moves and release, kept on `el` while a drag lasts, so it follows outside the element.
 * setPointerCapture throws for a pointer the engine no longer counts as active (WebKit and Chromium
 * do for a pointer already up, or one sent by script): then the drag simply follows inside `el`.
 */
export function capturePointer(el: Element, pointerId: number) {
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    // Nothing to keep: the gesture goes on without the capture.
  }
}
