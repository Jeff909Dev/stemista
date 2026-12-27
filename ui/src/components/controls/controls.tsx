import { forwardRef, useRef, type ButtonHTMLAttributes, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/**
 * Three looks for every control: a well (the dark window of a choice, a button or a stepper), what is
 * chosen or on (the well a step lighter, white ink; a toggle adds its LED) and solid (PLAY running, a
 * mute, a solo, SEND TO LIVE). Three heights that mean something: 24 inside a head, 28 to choose, 40 to
 * act. Amber is what to press next, a solo and the playhead, never a choice. Disabled is an explicit
 * grey, never opacity.
 */

/** A control's words. */
export const CONTROL = "font-mono text-[11px] font-semibold tracking-[0.06em] whitespace-nowrap";

/** A 40 px tile that cannot act now: only its outline. */
export const TILE_OFF: CSSProperties = { background: "transparent", boxShadow: "inset 0 0 0 1px var(--outline)", color: "var(--dfx-disabled)" };

type Native = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "className" | "disabled" | "aria-label" | "aria-pressed" | "style">;

type ButtonProps = Native & {
  children: ReactNode;
  /** well: a small button; tile: a 40 px one that acts; plain: only its ink. */
  look?: "well" | "tile" | "plain";
  disabled?: boolean;
  ariaLabel?: string;
  ariaPressed?: boolean;
  className?: string;
  style?: CSSProperties;
};

const LOOK: Record<NonNullable<ButtonProps["look"]>, CSSProperties> = {
  well: { background: "var(--well)", color: "var(--foreground)" },
  tile: { background: "var(--tile)", color: "var(--foreground)" },
  plain: { background: "transparent", color: "var(--foreground)" },
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ children, look = "well", disabled = false, ariaLabel, ariaPressed, className = "", style, title, ...rest }, ref) {
  const off = look === "tile" ? TILE_OFF : { ...LOOK[look], color: "var(--dfx-disabled)" };
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      disabled={disabled}
      title={title ?? ariaLabel}
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      style={disabled ? off : { ...LOOK[look], ...style }}
      className={`st-press st-focus inline-flex shrink-0 items-center justify-center rounded-[var(--stp-radius-sm)] p-0 select-none ${CONTROL} ${className}`}
    >
      {children}
    </button>
  );
});

export const Led = ({ on }: { on: boolean }) => <span aria-hidden="true" className="h-[5px] w-[5px] shrink-0 rounded-full" style={{ background: on ? "#ffffff" : "var(--st-led-off)" }} />;

/** An on/off button with its LED: LOOP, FORMANT, FULL MIX. */
export function Toggle({
  on,
  onChange,
  label,
  ariaLabel,
  title,
  disabled = false,
  size = 28,
  className = "",
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  size?: 24 | 28;
  className?: string;
}) {
  const lit = on && !disabled;
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!on)}
      style={{ height: size, padding: size === 24 ? "0 7px" : "0 8px", background: lit ? "linear-gradient(var(--on),var(--on)), var(--well)" : "var(--well)", color: disabled ? "var(--dfx-disabled)" : lit ? "#ffffff" : "var(--st-label)" }}
      className={`st-press st-focus inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[var(--stp-radius-sm)] select-none ${CONTROL} ${className}`}
    >
      <Led on={lit} />
      {label}
    </button>
  );
}

/** `disabled`: this one choice cannot be made now (LOOP with no loop drawn); its title says why. */
export type SegmentOption<V> = { value: V; label: ReactNode; ariaLabel?: string; title?: string; disabled?: boolean; width?: number };

/**
 * A radio group in one well. `value` null: none is chosen (a key moved by hand). Arrow keys move the
 * choice past a disabled segment; a click on the chosen one says so again (PICK opens its keys).
 */
export function Segmented<V extends string | number>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 28,
  padX = 8,
  fill = false,
  disabled = false,
  title,
  className = "",
}: {
  options: readonly SegmentOption<V>[];
  value: V | null;
  onChange: (value: V) => void;
  ariaLabel: string;
  size?: 24 | 28;
  padX?: number;
  /** The segments share the group's width. */
  fill?: boolean;
  disabled?: boolean;
  /** Why the whole group is off. */
  title?: string;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const index = options.findIndex((o) => o.value === value);
  /** Where Tab stops: on the choice, or on the first that can be pressed when it cannot or none is made. */
  const stop = index >= 0 && !options[index]?.disabled ? index : options.findIndex((o) => !o.disabled);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!delta || disabled) return;
    e.preventDefault();
    let next = index < 0 && delta < 0 ? 0 : index;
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
    <div role="radiogroup" aria-label={ariaLabel} aria-disabled={disabled || undefined} title={disabled ? title : undefined} onKeyDown={onKeyDown} className={`flex shrink-0 gap-0.5 rounded-[var(--stp-radius-sm)] p-0.5 ${className}`} style={{ height: size, background: "var(--well)" }}>
      {options.map((o, i) => {
        const checked = i === index;
        const off = disabled || !!o.disabled;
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
            title={(disabled ? title : undefined) ?? o.title ?? o.ariaLabel}
            tabIndex={i === stop ? 0 : -1}
            disabled={off}
            onClick={() => onChange(o.value)}
            style={{ padding: `0 ${padX}px`, width: o.width, color: off ? "var(--dfx-disabled)" : checked ? "#ffffff" : "var(--st-label)", background: checked && !off ? "var(--on)" : "transparent" }}
            className={`st-press st-focus flex h-full items-center justify-center gap-1 rounded-[var(--stp-radius-sm)] ${fill ? "flex-1" : ""} ${CONTROL}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** One value with a step either side, in one well: BEAT 1, the shift. */
export function Stepper({ children, label, down, up }: { children: ReactNode; label: string; down: StepProps; up: StepProps }) {
  return (
    <div role="group" aria-label={label} className="flex h-7 shrink-0 items-center rounded-[var(--stp-radius-sm)]" style={{ background: "var(--well)" }}>
      <StepButton {...down} />
      {children}
      <StepButton {...up} />
    </div>
  );
}
type StepProps = { icon: ReactNode; ariaLabel: string; title?: string; disabled: boolean; onClick: () => void };
const StepButton = ({ icon, ...rest }: StepProps) => (
  <Button look="plain" className="h-7 w-7" {...rest}>
    {icon}
  </Button>
);
