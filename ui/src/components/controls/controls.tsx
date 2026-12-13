import { forwardRef, useRef, type ButtonHTMLAttributes, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/**
 * The family's controls (Effectista's src/components/controls, Stepista Dirección 3) at the sizes of
 * Stemista's mock-up. A choice that is merely current is raised and white, never amber; amber is
 * the logo, the song on screen, the playhead, a solo and SEND TO LIVE. Disabled is an explicit grey
 * with a 1 px outline, never opacity.
 */

export const DISABLED_STYLE: CSSProperties = {
  backgroundImage: "none",
  backgroundColor: "transparent",
  boxShadow: "inset 0 0 0 1px var(--border)",
  color: "var(--dfx-disabled)",
};

const FOCUS = "outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]";

type Native = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "style" | "className" | "disabled" | "aria-label" | "aria-pressed">;

type ButtonProps = Native & {
  children: ReactNode;
  /** raised: the gradient and relief; chip: the flat dark square of a panel's small buttons; amber: SEND TO LIVE. */
  look?: "raised" | "chip" | "amber" | "plain";
  disabled?: boolean;
  ariaLabel?: string;
  ariaPressed?: boolean;
  className?: string;
  style?: CSSProperties;
};

const LOOK: Record<NonNullable<ButtonProps["look"]>, CSSProperties> = {
  raised: { backgroundImage: "var(--stp-btn-grad)", boxShadow: "var(--stp-relief-up)", color: "var(--foreground)" },
  chip: { backgroundColor: "var(--st-chip)", color: "var(--foreground)" },
  amber: { backgroundImage: "var(--stp-amber-grad)", boxShadow: "inset 0 1px 0 rgba(255,255,255,.35), 0 1px 0 rgba(0,0,0,.9)", color: "#1a0f00" },
  plain: { backgroundColor: "transparent", color: "var(--foreground)" },
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { children, look = "raised", disabled = false, ariaLabel, ariaPressed, className = "", style, title, ...rest },
  ref,
) {
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      disabled={disabled}
      title={title ?? ariaLabel}
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      style={{ ...(disabled ? DISABLED_STYLE : LOOK[look]), ...style }}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-[var(--stp-radius-sm)] p-0 ${FOCUS} ${
        disabled ? "cursor-not-allowed" : "cursor-pointer transition-[filter] duration-150 hover:brightness-115 active:brightness-95"
      } ${className}`}
    >
      {children}
    </button>
  );
});

/** A small flat button inside a panel: CLEAR DONE, RETRY, REVEAL. 24 px, mono, spaced capitals. */
export function ChipButton({ children, tone = "fg", className = "", ...rest }: Omit<ButtonProps, "look"> & { tone?: "fg" | "soft" }) {
  return (
    <Button
      look="chip"
      {...rest}
      className={`h-6 px-2 font-mono text-[11px] font-semibold tracking-[0.07em] ${className}`}
      style={{ ...(tone === "soft" && !rest.disabled ? { color: "var(--st-soft)" } : {}), ...rest.style }}
    >
      {children}
    </Button>
  );
}

export function Led({ on, className = "" }: { on: boolean; className?: string }) {
  return <span aria-hidden="true" className={`inline-block h-[5px] w-[5px] shrink-0 rounded-full ${className}`} style={{ background: on ? "var(--foreground)" : "var(--st-led-off)" }} />;
}

/** An on/off button with an LED: LOOP, KEEP VOCAL FORMANT, AT SELECTED. On is raised a step lighter and white. */
export function Toggle({
  on,
  onChange,
  label,
  ariaLabel,
  title,
  disabled = false,
  tracking = "0.06em",
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: ReactNode;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  tracking?: string;
}) {
  const style: CSSProperties = disabled
    ? DISABLED_STYLE
    : { backgroundImage: on ? "var(--dfx-on-grad)" : "var(--stp-btn-grad)", color: on ? "#ffffff" : "var(--st-label)" };
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!on)}
      style={{ ...style, letterSpacing: tracking }}
      className={`inline-flex h-7 shrink-0 select-none items-center gap-[7px] whitespace-nowrap rounded-[var(--stp-radius-sm)] px-[9px] font-mono text-[11px] font-semibold ${FOCUS} ${
        disabled ? "cursor-not-allowed" : "cursor-pointer hover:brightness-115"
      }`}
    >
      <Led on={on && !disabled} />
      {label}
    </button>
  );
}

/** `disabled`: this one choice cannot be made now (SEND LOOP with no loop drawn); its title says why. */
export type SegmentOption<V> = { value: V; label: ReactNode; ariaLabel?: string; title?: string; disabled?: boolean };

/**
 * A radio group drawn as one sunken window: the chosen segment raised and white. Arrow keys move the
 * choice, past a segment that is disabled. `fill`: the segments share the window's width. `dim`: the
 * choice does not apply now (START when sending to Session): the labels step down a grey and still choose.
 */
export function Segmented<V extends string | number>({
  options,
  value,
  onChange,
  ariaLabel,
  height,
  fontSize,
  padX,
  tracking,
  fill = false,
  sunken = false,
  disabled = false,
  dim,
  className = "",
}: {
  options: readonly SegmentOption<V>[];
  value: V;
  onChange: (value: V) => void;
  ariaLabel: string;
  height: 24 | 26 | 28;
  fontSize: 11 | 12;
  padX: number;
  tracking: string;
  fill?: boolean;
  /** The header's window: a sunken relief around it. */
  sunken?: boolean;
  disabled?: boolean;
  dim?: string;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!delta || disabled) return;
    e.preventDefault();
    let next = index;
    for (let step = 0; step < options.length; step++) {
      next = (next + delta + options.length) % options.length;
      if (!options[next]?.disabled) break;
    }
    const option = options[next];
    if (!option || option.disabled || next === index) return;
    onChange(option.value);
    refs.current[next]?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      onKeyDown={onKeyDown}
      className={`flex shrink-0 gap-0.5 rounded-[var(--stp-radius-sm)] p-0.5 ${className}`}
      style={{ background: "var(--display)", ...(sunken ? { boxShadow: "var(--stp-relief-down)" } : {}) }}
    >
      {options.map((o, i) => {
        const checked = i === index;
        const off = disabled || !!o.disabled;
        const ink = off ? "var(--dfx-disabled)" : dim ? (checked ? "var(--st-label)" : "var(--dfx-disabled)") : checked ? "#ffffff" : "var(--st-label)";
        return (
          <button
            key={String(o.value)}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={o.ariaLabel}
            title={[o.title ?? o.ariaLabel, dim].filter(Boolean).join(". ") || undefined}
            tabIndex={checked ? 0 : -1}
            disabled={off}
            onClick={() => onChange(o.value)}
            style={{
              height,
              fontSize,
              letterSpacing: tracking,
              padding: `0 ${padX}px`,
              color: ink,
              backgroundImage: checked && !off ? "var(--dfx-on-grad)" : "none",
            }}
            className={`${fill ? "flex-1" : ""} flex items-center justify-center whitespace-nowrap rounded-[var(--stp-radius-sm)] font-mono font-semibold ${FOCUS} ${
              off ? "cursor-not-allowed" : "cursor-pointer hover:text-[var(--foreground)]"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * A small mono label: TEMPO, LAUNCH, TO. The quiet tier: 10 px, widely spaced, in the label grey, so the
 * controls beside it (11 px, semibold, tight) and the values (sans, larger) read first.
 */
export function Label({ children, className = "", htmlFor, id }: { children: ReactNode; className?: string; htmlFor?: string; id?: string }) {
  const cls = `shrink-0 font-mono text-[10px] font-medium tracking-[0.16em] text-[var(--st-label)] ${className}`;
  return htmlFor ? (
    <label htmlFor={htmlFor} id={id} className={cls}>
      {children}
    </label>
  ) : (
    <span id={id} className={cls}>
      {children}
    </span>
  );
}

/** A panel: the gradient, the 1 px border, 12 px in. */
export function Panel({ children, className = "", ariaLabel, style }: { children: ReactNode; className?: string; ariaLabel: string; style?: CSSProperties }) {
  return (
    <section
      aria-label={ariaLabel}
      className={`flex min-h-0 flex-col rounded-[var(--stp-radius-lg)] border border-[var(--border)] p-3 ${className}`}
      style={{ backgroundImage: "var(--stp-panel-grad)", ...style }}
    >
      {children}
    </section>
  );
}

/** A panel's title: TEMPO MAP, KEY LOCK. */
export function PanelTitle({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <h2 className={`m-0 font-mono text-[11px] font-semibold tracking-[0.16em] ${className}`}>{children}</h2>;
}
