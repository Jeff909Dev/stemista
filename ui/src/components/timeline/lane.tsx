import { STEM_COLORS, type StemId } from "@shared/contract";
import { memo, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import type { Region } from "../../domain/loop";
import { rulerMarks, type View } from "../../domain/view";
import { waveColumns, type PeakSource } from "../../domain/waves";
import { stemWord } from "../../state/controller";
import { useApp, useTransport } from "../../state/use-app";
import { Button } from "../controls/controls";
import { Grip } from "../icons";
import { prepareCanvas, useSize } from "./use-size";

/**
 * A lane's strip takes its stem's colour: the name block at 14 % of it over the display, the wave's
 * ground at 6 %. A stem that does not sound (muted, or another soloed) or a lane with no song falls
 * back to the plain display, so mute and solo read across the whole strip.
 */
export const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, var(--display))`;
/** The small dark squares inside a tinted strip: the LED, the pitch, M and S. */
const WELL = "rgba(10,10,12,0.55)";

/** Bar lines and beat ticks inside a lane, and the colour of a stem that does not sound. */
const BAR_LINE = "rgba(255,255,255,0.075)";
const BEAT_LINE = "rgba(255,255,255,0.03)";
const SILENT = "#34343b";

/**
 * A lane's name block: the send LED, the stem's name, its pitch and the drag grip on one row; M, S and
 * the meter on the other. The LED says whether the stem goes with SEND TO LIVE and DRAG; the grip
 * drags this one stem, of the range SEND says (`canDrag` and `dragTitle`, worked out by the timeline).
 */
export const LaneHeader = memo(function LaneHeader({
  stem,
  enabled,
  send,
  muted,
  soloed,
  sounds,
  pitch,
  canDrag,
  dragTitle,
}: {
  stem: StemId;
  enabled: boolean;
  send: boolean;
  muted: boolean;
  soloed: boolean;
  sounds: boolean;
  pitch: string;
  canDrag: boolean;
  dragTitle: string | undefined;
}) {
  const { actions } = useApp();
  const name = stemWord(stem);
  const small = "h-5 w-5 p-0 font-mono text-[11px] font-bold";
  const dry = pitch === "DRY" || pitch === "—";
  const lit = enabled && sounds;
  return (
    <div data-lane-header={stem} className="box-border flex min-h-0 flex-col justify-center gap-2 rounded-l-[var(--stp-radius-sm)] px-2.5" style={{ background: lit ? tint(STEM_COLORS[stem], 14) : "var(--display)" }}>
      <div className="flex items-center gap-[7px]">
        <Button
          look="chip"
          ariaPressed={send}
          ariaLabel={`Send ${name}`}
          title={send ? `${name} goes to Live with SEND TO LIVE and DRAG` : `${name} stays out of SEND TO LIVE and DRAG (it still plays)`}
          disabled={!enabled}
          onClick={() => actions.toggleSend(stem)}
          className="h-5 w-5"
          style={enabled ? { backgroundColor: WELL } : undefined}
        >
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: send && enabled ? "var(--foreground)" : "var(--st-led-off)" }} />
        </Button>
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-bold tracking-[0.06em]" style={{ color: send && enabled ? STEM_COLORS[stem] : "var(--st-dim)" }}>
          {name}
        </span>
        <span className="flex h-[18px] items-center rounded-[var(--stp-radius-sm)] px-1.5 font-mono text-[11px] font-semibold whitespace-nowrap" style={{ background: WELL, color: dry ? "var(--st-dim)" : "var(--foreground)" }} title={pitch === "DRY" ? "DRUMS keep their pitch unless PITCH DRUMS is on" : `${name} moves ${pitch}`}>
          {pitch}
        </span>
        <Button
          look="plain"
          ariaLabel={`Drag ${name} to Live`}
          title={dragTitle}
          disabled={!canDrag}
          onPointerDown={(e: PointerEvent<HTMLButtonElement>) => e.button === 0 && canDrag && actions.dragStem(stem)}
          onClick={(e: MouseEvent<HTMLButtonElement>) => e.detail === 0 && canDrag && actions.dragStem(stem)}
          className="h-5 w-4"
          style={canDrag ? { cursor: "grab" } : { boxShadow: "none" }}
        >
          <Grip color={canDrag ? "var(--st-dim)" : "var(--dfx-disabled)"} />
        </Button>
      </div>
      <div className="flex items-center gap-[7px] pr-1">
        <Button
          look="chip"
          ariaPressed={muted}
          ariaLabel={`Mute ${name}`}
          disabled={!enabled}
          onClick={() => actions.toggleMute(stem)}
          className={small}
          style={muted && enabled ? { backgroundColor: "var(--foreground)", color: "var(--display)" } : enabled ? { backgroundColor: WELL, color: "var(--st-label)" } : undefined}
        >
          M
        </Button>
        <Button
          look="chip"
          ariaPressed={soloed}
          ariaLabel={`Solo ${name}`}
          disabled={!enabled}
          onClick={() => actions.toggleSolo(stem)}
          className={small}
          style={soloed && enabled ? { backgroundImage: "var(--stp-amber-grad)", color: "#1a0f00" } : enabled ? { backgroundColor: WELL, color: "var(--st-label)" } : undefined}
        >
          S
        </Button>
        <LaneMeter stem={stem} color={STEM_COLORS[stem]} />
      </div>
    </div>
  );
});

/** dBFS to 0..1 of the meter: −60 dB at the left, 0 dB at the right. */
const meterFraction = (db: number): number => Math.max(0, Math.min(1, (db + 60) / 60));

/**
 * The stem's level as it plays, from st_transport (30 Hz): its RMS as a bar in its colour and its peak as
 * a tick. A muted or silent stem shows nothing, so mute and solo read at a glance. Redraws only when the
 * level moves by a whole dB.
 */
const LaneMeter = memo(function LaneMeter({ stem, color }: { stem: StemId; color: string }) {
  const reading = useTransport((t) => {
    const level = t?.levels?.[stem];
    return level ? `${Math.round(level.rms)}|${Math.round(level.peak)}` : "";
  });
  const [rms, peak] = reading ? reading.split("|").map(Number) : [-Infinity, -Infinity];
  return (
    <div data-lane-meter={stem} aria-hidden="true" title={reading ? `${stemWord(stem)} ${peak} dB peak` : `${stemWord(stem)} silent`} className="relative ml-1 h-1.5 min-w-0 flex-1 overflow-hidden rounded-[1px]" style={{ background: WELL }}>
      {reading ? (
        <>
          <div className="h-full" style={{ width: `${meterFraction(rms!) * 100}%`, background: color, opacity: 0.85 }} />
          <div className="absolute top-0 h-full w-px" style={{ left: `${meterFraction(peak!) * 100}%`, background: "var(--foreground)" }} />
        </>
      ) : null}
    </div>
  );
});

/**
 * One lane's waveform on a canvas at the screen's density, drawn as one filled shape like Live's: a
 * column per device pixel, each the loudest peak of its beats (domain/waves.ts, which goes smoothly
 * between peaks when zoomed in past them), mirrored about the middle, over faint bar lines. With LOOP
 * on, what lies outside the loop is drawn at half strength. Redrawn on the next frame when the view,
 * the peaks, the colour, the loop or the size change; never reads layout while it paints.
 */
export const LaneCanvas = memo(function LaneCanvas({ stem, source, view, sounds, loop }: { stem: StemId; source: PeakSource | null; view: View; sounds: boolean; loop: Region | null }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height } = useSize(box);
  useEffect(() => {
    const el = canvas.current;
    if (!el || width <= 0 || height <= 0) return;
    const frame = requestAnimationFrame(() => {
      const ctx = prepareCanvas(el, width, height);
      if (!ctx) return;
      const marks = rulerMarks(view, width);
      ctx.fillStyle = BEAT_LINE;
      for (const x of marks.beats) ctx.fillRect(Math.round(x), 0, 1, height);
      ctx.fillStyle = BAR_LINE;
      for (const b of marks.bars) ctx.fillRect(Math.round(b.x), 0, 1, height);
      if (!source) return;
      // Device pixels from here on: one column each, no gaps.
      const dpr = el.width / width;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const w = el.width;
      const h = el.height;
      const cols = waveColumns(source, view, w);
      const mid = h / 2;
      const reach = mid * 0.9;
      const shape = (from: number, to: number) => {
        ctx.beginPath();
        ctx.moveTo(from, mid);
        for (let x = from; x < to; x++) ctx.lineTo(x + 0.5, mid - Math.max(0.5 * dpr, (cols[x] ?? 0) * reach));
        for (let x = to - 1; x >= from; x--) ctx.lineTo(x + 0.5, mid + Math.max(0.5 * dpr, (cols[x] ?? 0) * reach));
        ctx.closePath();
        ctx.fill();
      };
      ctx.fillStyle = sounds ? STEM_COLORS[stem] : SILENT;
      if (!loop) return shape(0, w);
      const a = Math.max(0, Math.min(w, Math.round(((loop.startBeat - view.startBeat) / view.beats) * w)));
      const b = Math.max(0, Math.min(w, Math.round(((loop.endBeat - view.startBeat) / view.beats) * w)));
      ctx.globalAlpha = 0.5;
      if (a > 0) shape(0, a);
      if (b < w) shape(b, w);
      ctx.globalAlpha = 1;
      if (b > a) shape(a, b);
    });
    return () => cancelAnimationFrame(frame);
  }, [source, view, sounds, stem, loop, width, height]);
  return (
    <div ref={box} data-lane={stem} className="relative min-h-0 overflow-hidden rounded-r-[var(--stp-radius-sm)]" style={{ background: source && sounds ? tint(STEM_COLORS[stem], 6) : "var(--display)" }}>
      <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 h-full w-full" />
    </div>
  );
});
