import type { TempoPoint } from "@shared/engine-api";
import { memo, useEffect, useRef, type PointerEvent } from "react";
import type { Region } from "../../domain/loop";
import { tempoMap, MAP_HEIGHT } from "../../domain/tempo-map";
import { centreOn, fitView, FREE_LABEL_MIN_PX, xOfBeat, type Extent, type View } from "../../domain/view";
import { waveColumns, type PeakSource } from "../../domain/waves";
import { useApp, useTransport } from "../../state/use-app";
import { capturePointer, prepareCanvas, useSize } from "./use-size";

const WAVE = "#2c2c34";
const CURVE = "#a3acc0";
const CHECK = "#cfcfd6";

type Props = {
  extent: Extent;
  view: View;
  sources: PeakSource[];
  curve: readonly TempoPoint[];
  bars: number;
  targetBpm: number | null;
  checkBar: number | null;
  loop: Region | null;
  loopOn: boolean;
  playing: boolean;
  /** The engine's free-tempo bar ranges (Analysis.freeBars). */
  free: [number, number][];
};

/**
 * The whole song at a glance, where the TEMPO MAP now lives in context: the stems summed, faint; the
 * song's tempo bar by bar against the target tempo (teal); the bar GRID CHECK measured worst; the
 * loop; the playhead; and the bright window of what the lanes show, which drags to scroll, or jumps
 * where a press lands.
 */
export const Overview = memo(function Overview({ extent, view, sources, curve, bars, targetBpm, checkBar, loop, loopOn, playing, free }: Props) {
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
      // The stems summed: each column's loudest stem.
      const cols = new Float32Array(Math.floor(width));
      for (const src of sources) {
        const c = waveColumns(src, whole, width);
        for (let i = 0; i < cols.length; i++) cols[i] = Math.max(cols[i] ?? 0, c[i] ?? 0);
      }
      // FREE bars: a step darker, hatched a tone above the bar ticks, under everything else.
      for (const [a, b] of free) {
        const x0 = xOfBeat(whole, (a - 1) * 4, width);
        const x1 = xOfBeat(whole, b * 4, width);
        ctx.fillStyle = "#060607";
        ctx.fillRect(x0, 0, x1 - x0, height);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, 0, x1 - x0, height);
        ctx.clip();
        ctx.strokeStyle = "#3c3c46";
        ctx.lineWidth = 1;
        for (let x = x0 - height; x < x1; x += 5) {
          ctx.beginPath();
          ctx.moveTo(x, height);
          ctx.lineTo(x + height, 0);
          ctx.stroke();
        }
        ctx.restore();
      }
      // The stems summed, one filled shape.
      const mid = height / 2;
      ctx.fillStyle = WAVE;
      ctx.beginPath();
      ctx.moveTo(0, mid);
      for (let x = 0; x < cols.length; x++) ctx.lineTo(x + 0.5, mid - Math.max(0.5, (cols[x] ?? 0) * (mid - 2)));
      for (let x = cols.length - 1; x >= 0; x--) ctx.lineTo(x + 0.5, mid + Math.max(0.5, (cols[x] ?? 0) * (mid - 2)));
      ctx.closePath();
      ctx.fill();
      if (loop) {
        const x0 = xOfBeat(whole, loop.startBeat, width);
        const x1 = xOfBeat(whole, loop.endBeat, width);
        ctx.fillStyle = loopOn ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.04)";
        ctx.fillRect(x0, 0, x1 - x0, height);
      }
      // The tempo, bar by bar, scaled to the bars outside FREE (their drift is the song's): FREE
      // stretches are drawn dimmer and held inside the strip.
      if (curve.length) {
        const isFree = (bar: number) => free.some(([a, b]) => bar >= a && bar <= b);
        const held = curve.filter((p) => !isFree(p.bar));
        const map = tempoMap(held.length ? held : curve, bars, targetBpm);
        const y = (v: number) => Math.max(1, Math.min(height - 1, 3 + (v / MAP_HEIGHT) * (height - 6)));
        const points = [...curve].sort((a, b) => a.bar - b.bar);
        const at = (p: TempoPoint): [number, number] => [xOfBeat(whole, (p.bar - 0.5) * 4, width), y(((map.top - p.bpm) / (map.top - map.bottom)) * MAP_HEIGHT)];
        ctx.lineWidth = 1.25;
        for (let i = 1; i < points.length; i++) {
          const p0 = points[i - 1]!;
          const p1 = points[i]!;
          ctx.strokeStyle = isFree(p0.bar) || isFree(p1.bar) ? "#4c505c" : CURVE;
          ctx.beginPath();
          ctx.moveTo(...at(p0));
          ctx.lineTo(...at(p1));
          ctx.stroke();
        }
        if (targetBpm !== null) {
          ctx.fillStyle = "#2fc6b4";
          ctx.fillRect(0, Math.round(y(map.lock.y)) - 0.5, width, 1.5);
        }
      }
      if (checkBar !== null) {
        const x = Math.round(xOfBeat(whole, (checkBar - 1) * 4, width));
        ctx.fillStyle = CHECK;
        for (let yy = 0; yy < height; yy += 4) ctx.fillRect(x, yy, 1, 2);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [sources, whole.startBeat, whole.beats, curve, bars, targetBpm, checkBar, loop, loopOn, free, width, height]); // eslint-disable-line react-hooks/exhaustive-deps

  const pct = (beat: number) => `${((beat - whole.startBeat) / whole.beats) * 100}%`;
  const drag = useRef<{ offset: number } | null>(null);
  const beatAt = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return whole.startBeat + (r.width > 0 ? ((e.clientX - r.left) / r.width) * whole.beats : 0);
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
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
      className="relative min-w-0 cursor-pointer touch-none overflow-hidden rounded-r-[var(--stp-radius-sm)]"
      style={{ background: "var(--display)" }}
    >
      <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 h-full w-full" />
      {free.map(([a, b]) => (
        <span
          key={`${a}-${b}`}
          data-free-bars={`${a}-${b}`}
          title={`FREE, bars ${a}–${b}: no drum hit holds the grid here, so the time map follows a smooth tempo curve. The song's tempo, drift and grid confidence describe the other bars.`}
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
      <div
        aria-hidden="true"
        data-overview-window
        className="pointer-events-none absolute top-0 bottom-0 rounded-[1px]"
        style={{ left: pct(view.startBeat), width: `${(view.beats / whole.beats) * 100}%`, background: "rgba(255,255,255,0.06)", boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.7)" }}
      />
      {playing && <OverviewPlayhead whole={whole} />}
    </div>
  );
});

function OverviewPlayhead({ whole }: { whole: View }) {
  const beat = useTransport((t) => (t?.songBeat == null ? null : Math.round(t.songBeat * 4) / 4));
  if (beat === null) return null;
  return <div aria-hidden="true" className="pointer-events-none absolute top-0 bottom-0 w-px" style={{ left: `${((beat - whole.startBeat) / whole.beats) * 100}%`, background: "var(--accent)" }} />;
}
