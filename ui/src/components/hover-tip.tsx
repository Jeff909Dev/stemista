import { useEffect, useRef, useState } from "react";
import type { HostHover } from "../bridge/types";
import { useApp } from "../state/use-app";

/** How long the mouse rests on a control before its tooltip shows, as macOS waits. */
const REST_MS = 600;
const OFFSET = { x: 12, y: 18 };
const MARGIN = 8;

/**
 * Tooltips while the plugin window is not the key one: WebKit then shows no `title` tooltip (it gets
 * no mouse moves), so the plugin sends where the mouse is (st_hover) and this shows the `title` of
 * the control under it, after the same rest a native tooltip waits. In a key window, or outside the
 * plugin, no st_hover comes and the native tooltips work.
 */
export function HoverTip() {
  const { onHover } = useApp();
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!onHover) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let shown: string | null = null;
    const stop = onHover((at: HostHover) => {
      const el = at ? document.elementFromPoint(at.x, at.y)?.closest<HTMLElement>("[title]") : null;
      const text = el?.getAttribute("title") || null;
      if (text === shown && text !== null) return;
      if (timer) clearTimeout(timer);
      shown = null;
      setTip(null);
      if (!at || !text) return;
      timer = setTimeout(() => {
        shown = text;
        setTip({ text, x: at.x, y: at.y });
      }, REST_MS);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [onHover]);

  useEffect(() => {
    const el = box.current;
    if (!tip || !el) return setPlace(null);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.min(tip.x + OFFSET.x, window.innerWidth - MARGIN - w);
    const top = tip.y + OFFSET.y + h > window.innerHeight - MARGIN ? tip.y - MARGIN - h : tip.y + OFFSET.y;
    setPlace({ left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) });
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={box}
      role="tooltip"
      className="pointer-events-none fixed z-50 max-w-[300px] rounded-[var(--stp-radius-sm)] border border-[var(--border)] px-2 py-1 text-[11px] leading-[1.35] text-[var(--foreground)]"
      style={{ left: place?.left ?? -9999, top: place?.top ?? -9999, background: "var(--surface-2)", boxShadow: "0 4px 14px rgba(0,0,0,.5)" }}
    >
      {tip.text}
    </div>
  );
}
