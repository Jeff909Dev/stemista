import { STEM_COLORS, type StemId } from "@shared/contract";
import { memo, useEffect, useRef, type PointerEvent } from "react";
import type { Region } from "../../domain/loop";
import { centreOn, fitView, FREE_LABEL_MIN_PX, xOfBeat, type Extent, type View } from "../../domain/view";
import { waveColumns, type PeakSource } from "../../domain/waves";
import { useApp, useTransport } from "../../state/use-app";
import { capturePointer, prepareCanvas, useSize } from "./use-size";

const HATCH = "#3c3c46";
const SILENT = "#34343b";
/** Above and under the stems' lines, CSS px. */
const PAD = 4;

type OverviewStem = { stem: StemId; source: PeakSource; sounds: boolean };

type Props = {
  extent: Extent;
  view: View;
  stems: OverviewStem[];
  loop: Region | null;
  loopOn: boolean;
  playing: boolean;
  /** The engine's free-tempo bar ranges (Analysis.freeBars). */
  free: [number, number][];
  enabled: boolean;
};

/**
 * The whole song at a glance: one thin line of music per stem, in its lane's colour, so where the vocal
 * comes in or the drums drop out reads at once; the loop; the playhead; and the bright window of what
 * the lanes show, which drags to scroll, or jumps where a press lands.
 */
export const Overview = memo(function Overview({ extent, view, stems, loop, loopOn, playing, free, enabled }: Props) {
  const { actions } = useApp();
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height } = useSize(box);
  const whole = fitView(extent);

  useEffect(() => {
    const el = canvas.current;
    if (!el || width <= 0 || height <= 0) return;
    const frame = requestAnimationFrame(() => {
      const ctx = prepareCanvas(el, width, height);
      if (!ctx) return;
      // FREE bars, hatched under everything else.
      for (const [a, b] of free) {
        const x0 = xOfBeat(whole, (a - 1) * 4, width);
        const x1 = xOfBeat(whole, b * 4, width);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, 0, x1 - x0, height);
        ctx.clip();
        ctx.strokeStyle = HATCH;
        ctx.lineWidth = 1;
        for (let x = x0 - height; x < x1; x += 5) {
          ctx.beginPath();
          ctx.moveTo(x, height);
          ctx.lineTo(x + height, 0);
          ctx.stroke();
        }
        ctx.restore();
      }
      const line = (height - 2 * PAD) / Math.max(1, stems.length);
      stems.forEach(({ stem, source, sounds }, i) => {
        const cols = waveColumns(source, whole, width);
        const mid = PAD + line * (i + 0.5);
        const reach = line / 2 - 0.5;
        ctx.fillStyle = sounds ? STEM_COLORS[stem] : SILENT;
        for (let x = 0; x < cols.length; x++) {
          const beat = whole.startBeat + (x / width) * whole.beats;
          ctx.globalAlpha = !loop || !loopOn || (beat >= loop.startBeat && beat < loop.endBeat) ? 0.85 : 0.4;
          const h = Math.max(0.25, (cols[x] ?? 0) * reach);
          ctx.fillRect(x, mid - h, 1, h * 2);
        }
      });
      ctx.globalAlpha = 1;
      if (loop) {
        const x0 = xOfBeat(whole, loop.startBeat, width);
        const x1 = xOfBeat(whole, loop.endBeat, width);
        ctx.fillStyle = loopOn ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.04)";
        ctx.fillRect(x0, 0, x1 - x0, height);
        ctx.fillStyle = loopOn ? "#e6e6ea" : "#6a6a73";
        ctx.fillRect(x0, 0, Math.max(2, x1 - x0), 2);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [stems, whole.startBeat, whole.beats, loop, loopOn, free, width, height]); // eslint-disable-line react-hooks/exhaustive-deps

  const pct = (beat: number) => `${((beat - whole.startBeat) / whole.beats) * 100}%`;
  const drag = useRef<{ offset: number } | null>(null);
  const beatAt = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return whole.startBeat + (r.width > 0 ? ((e.clientX - r.left) / r.width) * whole.beats : 0);
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !enabled) return;
    const beat = beatAt(e);
    const inside = beat >= view.startBeat && beat <= view.startBeat + view.beats;
    // A press outside the window brings it there; then, as inside, the window follows the drag.
    const next = inside ? view : centreOn(view, beat, extent);
    if (!inside) actions.setView(next);
    drag.current = { offset: beat - next.startBeat };
    capturePointer(e.currentTarget, e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    actions.setView({ startBeat: beatAt(e) - drag.current.offset, beats: view.beats });
  };
  const onUp = () => {
    drag.current = null;
  };

  return (
    <div
      ref={box}
      data-overview
      role="scrollbar"
      aria-label="Whole song: the window is what the lanes show"
      aria-controls="timeline-lanes"
      aria-orientation="horizontal"
      aria-valuemin={Math.round(extent.startBeat)}
      aria-valuemax={Math.round(extent.endBeat)}
      aria-valuenow={Math.round(view.startBeat)}
      title="The whole song: drag the window to scroll, or press where to look"
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      className="relative min-w-0 flex-1 touch-none overflow-hidden"
      style={{ background: "var(--display)", cursor: enabled ? "pointer" : "default" }}
    >
      <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 h-full w-full" />
      {free.map(([a, b]) => (
        <span
          key={`${a}-${b}`}
          data-free-bars={`${a}-${b}`}
          title={`FREE, bars ${a}–${b}: no drums hold the grid here, so it follows the music's own tempo`}
          className="absolute top-0 bottom-0 overflow-hidden"
          style={{ left: pct((a - 1) * 4), width: `${(((b - a + 1) * 4) / whole.beats) * 100}%` }}
        >
          {((b - a + 1) * 4 * width) / whole.beats >= FREE_LABEL_MIN_PX && (
            <span data-free-label="overview" className="absolute bottom-[2px] left-[3px] rounded-[2px] px-[2px] font-mono text-[11px] leading-[11px] font-semibold tracking-[0.1em] text-[var(--st-label)]" style={{ background: "var(--display)" }}>
              FREE
            </span>
          )}
        </span>
      ))}
      {enabled && <div
        aria-hidden="true"
        data-overview-window
        className="pointer-events-none absolute top-0 bottom-0 rounded-[1px]"
        style={{ left: pct(view.startBeat), width: `${(view.beats / whole.beats) * 100}%`, background: "rgba(255,255,255,0.06)", boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.8)" }}
      />}
      {playing && <OverviewPlayhead whole={whole} />}
    </div>
  );
});

function OverviewPlayhead({ whole }: { whole: View }) {
  const beat = useTransport((t) => (t?.songBeat == null ? null : Math.round(t.songBeat * 4) / 4));
  if (beat === null) return null;
  return <div aria-hidden="true" className="pointer-events-none absolute top-0 bottom-0 w-px" style={{ left: `${((beat - whole.startBeat) / whole.beats) * 100}%`, background: "var(--accent)" }} />;
}
