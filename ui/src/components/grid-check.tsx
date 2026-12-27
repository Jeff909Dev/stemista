import type { GridCheck } from "@shared/engine-api";
import type { RefObject } from "react";
import { freeBars, freeTempoText } from "../domain/finding";
import { fmtDrift, fmtMs, fmtStrength } from "../domain/format";
import { lockedInk } from "../domain/grid-ink";
import { MAP_HEIGHT, MAP_WIDTH, tempoMap } from "../domain/tempo-map";
import { playBpmOf, songOf } from "../state/derive";
import { useAppState } from "../state/use-app";
import { Popover } from "./overlay/popover";

/** The range the cells show, ms either side of the grid line. */
const RANGE_MS = 40;
const FACT = "font-mono text-[11px] text-[var(--st-label)]";

/** The proof behind LOCKED: the song's worst bar before and after the lock, and the tempo it had to follow. */
export function GridCheckPopover({ anchor, check, onClose }: { anchor: RefObject<HTMLElement | null>; check: GridCheck; onClose: () => void }) {
  const s = useAppState();
  const song = songOf(s);
  if (!song) return null;
  const { analysis } = song;
  const free = freeBars(song);
  // Scaled to the bars the drums hold, as the drift is: the FREE ones are drawn dimmer behind them.
  const held = analysis.tempoCurve.filter((p) => !free.some(([a, b]) => p.bar >= a && p.bar <= b));
  const map = tempoMap(held.length ? held : analysis.tempoCurve, analysis.bars, playBpmOf(s, song));
  return (
    <Popover anchorRef={anchor} onClose={onClose} role="dialog" ariaLabel="Grid check" className="w-[360px] p-3">
      <div className="flex flex-col gap-2">
        <span className="flex justify-between text-[12px] text-[var(--st-soft)]">
          <span>
            Worst bar, <span className="font-semibold text-[var(--foreground)]">{check.bar}</span>
          </span>
          <span className={FACT}>±{RANGE_MS} ms</span>
        </span>
        <CheckRow label="SONG" ms={check.unlockedMs} tick="var(--st-beats)" />
        <CheckRow label="LOCKED" ms={check.lockedMs} tick="var(--st-ok)" ink={lockedInk(check.maxLockedMs)} />
        <span className="mt-1 flex justify-between text-[12px] text-[var(--st-soft)]">
          <span>The song's tempo, bar by bar</span>
          <span className={FACT}>{fmtDrift(analysis.driftBpm)} BPM</span>
        </span>
        <svg viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`} preserveAspectRatio="none" className="h-14 w-full" style={{ background: "var(--display)" }} role="img" aria-label={`The song's tempo wanders ${fmtDrift(analysis.driftBpm)} BPM; the line is the tempo it plays at`}>
          <line x1="0" x2={MAP_WIDTH} y1={map.lock.y} y2={map.lock.y} stroke="var(--st-ok)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          <path d={map.path} fill="none" stroke="var(--st-beats)" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="text-[11px] leading-[1.45] text-[var(--st-soft)]">{freeTempoText(song) ? `${freeTempoText(song)}.` : "A flam is heard above 5 ms."}</span>
        <span className={FACT}>GRID CONFIDENCE {fmtStrength(analysis.gridConfidence)}</span>
      </div>
    </Popover>
  );
}

function CheckRow({ label, ms, tick, ink }: { label: string; ms: number[]; tick: string; ink?: string }) {
  const worst = ms.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  const value = label === "LOCKED" ? fmtMs(Math.max(...ms.map(Math.abs))) : fmtMs(worst, true);
  return (
    <div className="flex items-center gap-1.5" aria-label={`${label}: ${value}`} role="img">
      <span className="w-14 font-mono text-[11px] text-[var(--st-label)]">{label}</span>
      {ms.map((m, i) => (
        <div key={i} className="relative h-5 flex-1" style={{ background: "var(--display)" }}>
          <div className="absolute top-0 bottom-0 left-1/2 w-px" style={{ background: "var(--border)" }} />
          <div className="absolute top-[3px] bottom-[3px] w-0.5" style={{ left: `calc(50% + ${(Math.max(-1, Math.min(1, m / RANGE_MS)) * 40).toFixed(1)}% - 1px)`, background: tick }} />
        </div>
      ))}
      <span className="w-12 text-right font-mono text-[11px] font-semibold whitespace-nowrap" style={{ color: ink ?? (Math.abs(worst) > 5 ? "var(--st-bad)" : "var(--st-soft)") }}>
        {value}
      </span>
    </div>
  );
}
