import type { CSSProperties, ReactNode } from "react";

/**
 * The window's one rule: every row is a lane. A name on the left in the row's colour, what it holds on
 * the right, and one seam between them from the top of the window to the bottom, CSS px. The seam is a
 * 4 px spine that lights: teal while the song is locked, each stem's level as it plays, amber when SEND
 * can go.
 */
export const HEAD_W = 204;
export const SPINE_W = 4;
export const COLUMNS = `${HEAD_W}px ${SPINE_W}px minmax(0,1fr)`;

const NEUTRAL = "#ffffff";

/** `pct` of a row's colour over the display. */
export const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, var(--display))`;

/** What a row is painted with: its colour (none: a neutral grey) at the strength of a head and of a body. */
export type Surface = { head: string; body: string };
export const surfaceOf = (color: string | null, body = 6): Surface => (color ? { head: tint(color, 14), body: tint(color, body) } : { head: tint(NEUTRAL, 9), body: tint(NEUTRAL, 6) });

/** A row's name: SONGS, LOCKED, VOCALS, SEND. */
export const NAME = "font-mono text-[13px] font-bold tracking-[0.06em] whitespace-nowrap";

/** One row across the window, `height` px with the black line under it. */
export function Row({
  as: Tag = "section",
  label,
  height,
  surface,
  spine,
  head,
  headClass = "items-center",
  children,
  style,
}: {
  as?: "section" | "footer";
  label?: string;
  height: number;
  surface: Surface;
  spine?: ReactNode;
  head: ReactNode;
  headClass?: string;
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <Tag data-row aria-label={label} className="grid flex-none" style={{ gridTemplateColumns: COLUMNS, height: height - 1, marginBottom: 1, ...style }}>
      <div className={`flex min-w-0 pr-2 pl-3 ${headClass}`} style={{ background: surface.head }}>
        {head}
      </div>
      <div className="relative" style={{ background: surface.head }}>
        {spine}
      </div>
      <div data-row-body className="relative min-w-0" style={{ background: surface.body }}>
        {children}
      </div>
    </Tag>
  );
}

/** A spine lit whole: the row's state in its colour; `pulse` while the engine works on it. */
export const Spine = ({ color, pulse = false }: { color: string; pulse?: boolean }) => (
  <span aria-hidden="true" className="absolute inset-0" style={{ background: color, animation: pulse ? "st-pulse 1.2s ease-in-out infinite" : undefined }} />
);
