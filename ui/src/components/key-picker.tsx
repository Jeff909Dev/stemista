import type { Key } from "@shared/engine-api";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ALL_KEYS, camelot, keyLabel, sameKey } from "../domain/keys";
import { Popover } from "./overlay/popover";

/**
 * The 24 keys, minors over majors, each with its Camelot code: for the song's key (KEY) and for the
 * key to play in when Live does not say one (KEY LOCK). Focus lands on the current key; Tab walks the
 * grid, Escape closes and gives focus back.
 */
export function KeyPicker({
  anchor,
  title,
  value,
  onPick,
  onClose,
  header,
  footer,
}: {
  anchor: RefObject<HTMLElement | null>;
  title: string;
  value: Key | null;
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
    <Popover anchorRef={anchor} onClose={onClose} role="dialog" ariaLabel={title} className="p-2.5">
      <div className="flex flex-col gap-2">
        {header}
        <span className="font-mono text-[11px] tracking-[0.14em] text-[var(--st-label)]">{title.toUpperCase()}</span>
        {rows.map((row, r) => (
          <div key={r} className="grid grid-cols-6 gap-1">
            {row.map((k, i) => {
              const on = sameKey(k, value);
              return (
                <button
                  key={keyLabel(k)}
                  ref={(el) => {
                    if (on) current.current = el;
                    if (r === 0 && i === 0) first.current = el;
                  }}
                  type="button"
                  aria-pressed={on}
                  aria-label={`${keyLabel(k)}, ${camelot(k)}`}
                  onClick={() => onPick(k)}
                  className="flex h-9 w-[58px] cursor-pointer flex-col items-center justify-center gap-px rounded-[var(--stp-radius-sm)] outline-none hover:brightness-125 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)]"
                  style={on ? { backgroundImage: "var(--dfx-on-grad)", color: "#fff" } : { background: "var(--st-chip)", color: "var(--foreground)" }}
                >
                  <span className="text-[12px] font-semibold">{keyLabel(k)}</span>
                  <span className="font-mono text-[11px] text-[var(--st-label)]">{camelot(k)}</span>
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
