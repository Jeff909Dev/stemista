// The mock-up's icons, drawn as it draws them. Each is decorative: its button carries the label.

type IconProps = { color?: string; className?: string };

/** The mark: a stem splitting in three, in a rounded square. */
export function Mark({ size = 28, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="var(--accent)" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="2" y="2" width="16" height="16" rx="3" strokeWidth="2" />
      <path d="M5.2 10h2.6M7.8 10l3-3.2h3.6M7.8 10h6.6M7.8 10l3 3.2h3.6" strokeWidth="1.6" />
    </svg>
  );
}

export const Chevron = ({ color = "var(--st-label)", className = "" }: IconProps) => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke={color} strokeWidth="1.5" aria-hidden="true" className={className}>
    <path d="M3 4.5l3 3 3-3" />
  </svg>
);

export const Plus = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M6 2v8M2 6h8" />
  </svg>
);

export const PlayIcon = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M3 1.8v8.4L10 6z" fill={color} />
  </svg>
);

export const StopIcon = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <rect x="2" y="2" width="8" height="8" rx="1" fill={color} />
  </svg>
);

export const Grip = ({ color = "var(--st-dim)" }: IconProps) => (
  <svg width="10" height="12" viewBox="0 0 10 12" fill={color} aria-hidden="true">
    <circle cx="3" cy="2.5" r="1.1" />
    <circle cx="7" cy="2.5" r="1.1" />
    <circle cx="3" cy="6" r="1.1" />
    <circle cx="7" cy="6" r="1.1" />
    <circle cx="3" cy="9.5" r="1.1" />
    <circle cx="7" cy="9.5" r="1.1" />
  </svg>
);

export const Left = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke={color} strokeWidth="1.6" aria-hidden="true">
    <path d="M6.5 2L3.5 5l3 3" />
  </svg>
);

export const Right = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke={color} strokeWidth="1.6" aria-hidden="true">
    <path d="M3.5 2l3 3-3 3" />
  </svg>
);

export const Minus = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M2 5h6" />
  </svg>
);

export const SmallPlus = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M2 5h6M5 2v6" />
  </svg>
);

export const Export = ({ color = "var(--foreground)" }: IconProps) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M3 13h10" />
  </svg>
);

export const ArrowRight = ({ color = "var(--st-label)" }: IconProps) => (
  <svg width="16" height="12" viewBox="0 0 16 12" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M1 6h13M10 2l4 4-4 4" />
  </svg>
);

export const Close = ({ color = "var(--st-label)" }: IconProps) => (
  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke={color} strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <path d="M1.5 1.5l5 5M6.5 1.5l-5 5" />
  </svg>
);
