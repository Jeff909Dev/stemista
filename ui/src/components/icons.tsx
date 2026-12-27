// Every icon of the window, drawn on one 12 px box in one 1.4 px round stroke and inked by its control
// (currentColor). Each is decorative: its button carries the name.

import type { ReactNode } from "react";

/** The mark: a stem splitting in three, in a rounded square. */
export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="var(--accent)" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2" width="16" height="16" rx="3" strokeWidth="2" />
      <path d="M5.2 10h2.6M7.8 10l3-3.2h3.6M7.8 10h6.6M7.8 10l3 3.2h3.6" strokeWidth="1.6" />
    </svg>
  );
}

const Line = ({ children, size = 12 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
    {children}
  </svg>
);

export const Chevron = () => <Line><path d="M3 4.5l3 3 3-3" /></Line>;
export const Left = () => <Line><path d="M7.5 3l-3 3 3 3" /></Line>;
export const Right = () => <Line><path d="M4.5 3l3 3-3 3" /></Line>;
export const Plus = ({ size }: { size?: number }) => <Line size={size}><path d="M6 2v8M2 6h8" /></Line>;
export const Minus = () => <Line><path d="M2 6h8" /></Line>;
export const Close = () => <Line><path d="M3 3l6 6M9 3l-6 6" /></Line>;
export const Retry = () => <Line><path d="M9.6 4.4A4 4 0 1 0 10 6.6M10 2v2.6H7.4" /></Line>;
/** The loop before this one, back. */
export const Undo = () => <Line><path d="M4.5 2L2 4.5 4.5 7M2 4.5h5a2.75 2.75 0 0 1 0 5.5H4.5" /></Line>;
export const Folder = () => <Line size={14}><path d="M1.2 2.8h3.2L5.6 4h5.2v5.4H1.2z" /></Line>;
export const Search = () => <Line><circle cx="5.2" cy="5.2" r="3.4" /><path d="M7.8 7.8L10.4 10.4" /></Line>;
/** A stem that goes to Live. */
export const Check = () => <Line><path d="M2.4 6.4L4.9 9l4.8-6" /></Line>;

export const PlayIcon = () => (
  <svg width="14" height="16" viewBox="0 0 14 16" aria-hidden="true">
    <path d="M1.5 1v14L13 8z" fill="currentColor" />
  </svg>
);

export const StopIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    <rect width="14" height="14" rx="1" fill="currentColor" />
  </svg>
);

/** Stems sounding, on the row's cell of the song they belong to. */
export const Sounding = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true" className="shrink-0">
    <rect x="0.5" y="4" width="2" height="6" />
    <rect x="4" y="0.5" width="2" height="9.5" />
    <rect x="7.5" y="2.5" width="2" height="7.5" />
  </svg>
);

export const Grip = () => (
  <svg width="10" height="12" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true" className="shrink-0">
    {[2.5, 6, 9.5].map((y) => (
      <g key={y}>
        <circle cx="3" cy={y} r="1.1" />
        <circle cx="7" cy={y} r="1.1" />
      </g>
    ))}
  </svg>
);

/** From the song's value to the one it plays at. */
export const ArrowRight = () => (
  <svg width="16" height="12" viewBox="0 0 16 12" fill="none" stroke="var(--st-label)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M1 6h13M10 2l4 4-4 4" />
  </svg>
);
