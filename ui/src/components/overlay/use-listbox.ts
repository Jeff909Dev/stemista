import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { listboxKey, typeahead, type ListboxLayout } from "./listbox-keys";

/**
 * Roving tabindex over real <button role="option"> elements: focus lands on
 * the chosen option when the listbox opens, the keys follow `listboxKey`,
 * printable keys type ahead, and Enter/Space choose by native activation.
 * Escape belongs to the Popover that hosts the list. A list that is part of
 * a larger dialog passes `focusOnOpen: false` and lets the dialog place focus.
 */
export function useListbox({
  layout,
  labels,
  initialIndex,
  focusOnOpen = true,
}: {
  layout: ListboxLayout;
  labels: readonly string[];
  initialIndex: number;
  focusOnOpen?: boolean;
}) {
  const refs = useRef<Array<HTMLElement | null>>([]);
  const [active, setActive] = useState(Math.max(0, initialIndex));
  const typed = useRef({ text: "", at: 0 });

  useEffect(() => {
    if (!focusOnOpen) return;
    const raf = requestAnimationFrame(() => {
      const el = refs.current[Math.max(0, initialIndex)];
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
    // Only on open: the initial option is where focus enters, later renders must not pull it back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focusIndex = useCallback((i: number) => {
    setActive(i);
    const el = refs.current[i];
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const move = listboxKey(e.key, active, layout);
    if (move.kind === "move") {
      e.preventDefault();
      focusIndex(move.index);
      return;
    }
    if (e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = performance.now();
      typed.current = { text: now - typed.current.at < 700 ? typed.current.text + e.key : e.key, at: now };
      const from = typed.current.text.length > 1 ? active - 1 : active;
      const hit = typeahead(labels, from, typed.current.text);
      if (hit >= 0) {
        e.preventDefault();
        focusIndex(hit);
      }
    }
  };

  const optionProps = (i: number) => ({
    ref: (el: HTMLElement | null) => {
      refs.current[i] = el;
    },
    role: "option" as const,
    tabIndex: i === active ? 0 : -1,
    onFocus: () => setActive(i),
  });

  return { onKeyDown, optionProps, active };
}
