import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

/**
 * The one overlay contract (Stepista design rules § Overlays) for
 * non-modal popovers: closes on Escape, on a pointer down outside and when
 * focus lands outside it, Tab past its last control included; Escape and a
 * choice give focus back to the trigger. Escape inside the panel goes first
 * to what has the focus, so a confirmation in it cancels without closing it.
 * The panel renders in a portal with fixed coordinates, so a scrolling lane
 * list never clips it, and flips above the trigger when there is no room below. In a row of the window
 * ([data-row]) it opens clear of the whole row, so what it changes stays in sight.
 */
type PopoverProps = {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: (reason: "escape" | "outside" | "blur") => void;
  role: "dialog" | "listbox";
  ariaLabel: string;
  align?: "start" | "end";
  /** Match the trigger's width (selects). */
  matchWidth?: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
};

const MARGIN = 8;
const GAP = 4;

export function Popover({ anchorRef, onClose, role, ariaLabel, align = "start", matchWidth = false, children, className = "", id }: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth?: number } | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  const escape = useCallback(() => {
    onCloseRef.current("escape");
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef]);

  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const a = anchor.getBoundingClientRect();
      const w = Math.max(panel.offsetWidth, matchWidth ? a.width : 0);
      const h = panel.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const row = (anchor.closest("[data-row]") ?? anchor).getBoundingClientRect();
      const below = vh - row.bottom - GAP - MARGIN;
      const top = h <= below || row.top < below ? row.bottom + GAP : row.top - GAP - h;
      const rawLeft = align === "end" ? a.right - w : a.left;
      const left = Math.min(Math.max(MARGIN, rawLeft), vw - MARGIN - w);
      setPos({ left: Math.round(left), top: Math.round(Math.max(MARGIN, top)), minWidth: matchWidth ? Math.round(a.width) : undefined });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef, align, matchWidth]);

  useEffect(() => {
    const inside = (node: EventTarget | null) =>
      node instanceof Node && (panelRef.current?.contains(node) || anchorRef.current?.contains(node));
    const onPointerDown = (e: PointerEvent) => {
      if (!inside(e.target)) onCloseRef.current("outside");
    };
    // With the focus outside the panel (on the trigger), Escape is the popover's before anything
    // else, such as a dialog around the trigger. Inside, the panel's onKeyDown takes it.
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target instanceof Node && panelRef.current?.contains(e.target))) return;
      e.stopPropagation();
      escape();
    };
    // The panel sits at the end of the document, so Tab past its last control leaves it with no
    // relatedTarget: the focus landing anywhere outside closes it, not the focus leaving.
    const onFocusIn = (e: FocusEvent) => {
      if (!inside(e.target)) onCloseRef.current("blur");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [anchorRef, escape]);

  const onPanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    escape();
  };

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      onKeyDown={onPanelKeyDown}
      className={`fixed z-50 rounded-[var(--stp-radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] animate-[fade-in_100ms_ease-out] ${className}`}
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        minWidth: pos?.minWidth,
        boxShadow: "var(--float)",
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
