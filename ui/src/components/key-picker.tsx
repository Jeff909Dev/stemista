import type { Key } from "@shared/engine-api";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ALL_KEYS, camelot, keyLabel, sameKey } from "../domain/keys";
import { Popover } from "./overlay/popover";
import { NAME } from "./row";

/**
 * The 24 keys, minors over majors, each with its Camelot code: for the song's key and for the key to
 * play in (PICK). It stays open while keys are tried by ear; Escape or a press outside closes it.
 * Focus lands on the current key and Tab walks the grid.
 */
export function KeyPicker({
  anchor,
  title,
  heading,
  value,
  now = null,
  onPick,
  onClose,
  header,
  footer,
}: {
  anchor: RefObject<HTMLElement | null>;
  title: string;
  /** What the 24 keys set, over them: the song's key and the target's look alike. */
  heading: string;
  value: Key | null;
  /** The key it plays in now, when that is not `value`: outlined, so a pick starts from it. */
  now?: Key | null;
  onPick: (key: Key) => void;
  onClose: () => void;
  /** Above the keys: what the engine found (the song's key popover). */
  header?: ReactNode;
  footer?: ReactNode;
}) {
  const current = useRef<HTMLButtonElement | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const raf = requestAnimationFrame(() => (current.current ?? first.current)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
  }, []);
  const rows = [ALL_KEYS.filter((k) => k.mode === "minor"), ALL_KEYS.filter((k) => k.mode === "major")];
  return (
    <Popover anchorRef={anchor} onClose={onClose} role="dialog" ariaLabel={title} className="p-3">
      <div className="flex w-[388px] flex-col gap-2">
        <span className={`${NAME} leading-none`}>{heading}</span>
        {header}
        {rows.map((row, r) => (
          <div key={r} className="grid grid-cols-6 gap-1">
            {row.map((k, i) => {
              const on = sameKey(k, value);
              const here = !on && sameKey(k, now);
              return (
                <button
                  key={keyLabel(k)}
                  ref={(el) => {
                    if (on || here) current.current = el;
                    if (r === 0 && i === 0) first.current = el;
                  }}
                  type="button"
                  aria-pressed={on}
                  aria-label={`${keyLabel(k)}, ${camelot(k)}${here ? ", plays in it now" : ""}`}
                  onClick={() => onPick(k)}
                  className="st-press st-focus flex h-9 flex-col items-center justify-center gap-0.5 rounded-[var(--stp-radius-sm)]"
                  style={on ? { background: "var(--foreground)", color: "var(--display)" } : { background: "var(--well)", color: here ? "var(--st-ok)" : "var(--foreground)", boxShadow: here ? "inset 0 0 0 1px var(--st-ok)" : undefined }}
                >
                  <span className="text-[12px] leading-none font-semibold">{keyLabel(k)}</span>
                  <span className="font-mono text-[11px] leading-none" style={{ color: on ? "var(--display)" : "var(--st-label)" }}>
                    {camelot(k)}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
        {footer}
      </div>
    </Popover>
  );
}
