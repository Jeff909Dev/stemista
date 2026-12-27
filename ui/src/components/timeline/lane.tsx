import { STEM_COLORS, type StemId } from "@shared/contract";
import { memo, useEffect, useRef, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import type { Region } from "../../domain/loop";
import { rulerMarks, type View } from "../../domain/view";
import { waveColumns, type PeakSource } from "../../domain/waves";
import { stemWord } from "../../state/controller";
import { useApp, useTransport } from "../../state/use-app";
import { Button, Toggle } from "../controls/controls";
import { Check, Grip } from "../icons";
import { NAME, tint } from "../row";
import { prepareCanvas, useSize } from "./use-size";

/** Bar lines and beat ticks inside a lane, and the colour of a stem that does not sound. */
const BAR_LINE = "rgba(255,255,255,0.075)";
const BEAT_LINE = "rgba(255,255,255,0.03)";
const SILENT = "#34343b";

/** A lane's surface: its stem's colour; fainter with no song; none for a stem muted or left out by a solo. */
const headOf = (stem: StemId, enabled: boolean, sounds: boolean) => (!enabled ? tint(STEM_COLORS[stem], 7) : sounds ? tint(STEM_COLORS[stem], 14) : tint("#ffffff", 7));
const bodyOf = (stem: StemId, enabled: boolean, sounds: boolean) => (!enabled ? tint(STEM_COLORS[stem], 3) : sounds ? tint(STEM_COLORS[stem], 6) : tint("#ffffff", 3));

/**
 * A lane's name block: whether the stem goes to Live, its name, mute and solo, how far it moves and
 * the one choice that is its own (FORMANT for the vocal, PITCH for the drums). All of it but its
 * controls drags the stem into Live, of the range SEND says; the grip is its sign.
 */
export const LaneHeader = memo(function LaneHeader({
  row,
  stem,
  enabled,
  send,
  muted,
  soloed,
  sounds,
  moves,
  option,
  canDrag,
  dragTitle,
}: {
  row: number;
  stem: StemId;
  enabled: boolean;
  send: boolean;
  muted: boolean;
  soloed: boolean;
  sounds: boolean;
  /** The semitones it moves; null: it keeps its pitch. */
  moves: string | null;
  /** FORMANT or PITCH, on or off; null on a lane that has neither. */
  option: boolean | null;
  canDrag: boolean;
  dragTitle: string | undefined;
}) {
  const { actions } = useApp();
  const name = stemWord(stem);
  const square = "h-6 w-6";
  return (
    <div data-lane-header={stem} className="relative flex min-h-0 min-w-0 flex-col justify-center gap-2 pr-2 pl-3" style={{ gridColumn: 1, gridRow: row, background: headOf(stem, enabled, sounds) }}>
      <button
        type="button"
        aria-label={`Drag ${name} to Live`}
        title={dragTitle}
        disabled={!canDrag}
        onPointerDown={(e: PointerEvent<HTMLButtonElement>) => e.button === 0 && canDrag && actions.dragStem(stem)}
        onClick={(e: MouseEvent<HTMLButtonElement>) => e.detail === 0 && canDrag && actions.dragStem(stem)}
        className="st-press absolute inset-0 border-0 bg-transparent p-0 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)]"
        style={{ cursor: canDrag ? "grab" : "default" }}
      />
      <div className="pointer-events-none relative flex items-center gap-2">
        <Button
          ariaPressed={send}
          ariaLabel={`Send ${name}`}
          title={send ? `${name} goes to Live with DRAG and SEND TO LIVE` : `${name} stays here: it plays, but does not go to Live`}
          disabled={!enabled}
          onClick={() => actions.toggleSend(stem)}
          className={`pointer-events-auto ${square}`}
          style={send ? { background: "linear-gradient(var(--on),var(--on)), var(--well)", color: enabled ? "#ffffff" : "var(--dfx-disabled)" } : { boxShadow: "inset 0 0 0 1px var(--st-dim)" }}
        >
          {send && <Check />}
        </Button>
        <span className={`min-w-0 flex-1 truncate ${NAME}`} style={{ color: !enabled ? tint(STEM_COLORS[stem], 72) : send ? STEM_COLORS[stem] : "var(--st-label)" }}>
          {name}
        </span>
        <span className="flex w-6 justify-center" style={{ color: canDrag ? "var(--st-label)" : "var(--st-led-off)" }}>
          <Grip />
        </span>
      </div>
      <div className="pointer-events-none relative flex items-center gap-1 [&>button]:pointer-events-auto">
        <Button ariaPressed={muted} ariaLabel={`Mute ${name}`} disabled={!enabled} onClick={() => actions.toggleMute(stem)} className={square} style={muted ? { background: "var(--foreground)", color: "var(--display)" } : { color: "var(--st-label)" }}>
          M
        </Button>
        <Button ariaPressed={soloed} ariaLabel={`Solo ${name}`} disabled={!enabled} onClick={() => actions.toggleSolo(stem)} className={square} style={soloed ? { backgroundImage: "var(--stp-amber-grad)", color: "#1a0f00" } : { color: "var(--st-label)" }}>
          S
        </Button>
        <span data-moves={moves ?? "dry"} className="w-8 text-center font-mono text-[11px] font-semibold" style={{ color: moves ? "var(--foreground)" : "var(--st-label)" }} title={moves ? `${name} moves ${moves} semitones` : enabled ? `${name} keep their pitch` : undefined}>
          {enabled ? (moves ?? "0") : ""}
        </span>
        {stem === "vocals" && (
          <Toggle size={24} on={!!option} disabled={!enabled} onChange={(on) => actions.setOptions({ formant: on })} label="FORMANT" ariaLabel="Keep the vocal's formants when it moves" title="On: the voice keeps its character when the key moves it" />
        )}
        {stem === "drums" && <Toggle size={24} on={!!option} disabled={!enabled} onChange={(on) => actions.setOptions({ pitchDrums: on })} label="PITCH" ariaLabel="Move the drums with the key too" title="On: the drums move with the key too" />}
      </div>
    </div>
  );
});

/** dBFS to 0..1 of the meter: −60 dB at the foot, 0 dB at the top. */
const meterFraction = (db: number): number => Math.max(0, Math.min(1, (db + 60) / 60));

/**
 * The stem's level as it plays, on the lane's own spine: its RMS as a bar in its colour, its peak as a
 * tick (st_transport, 30 Hz). A muted or silent stem shows nothing. Redraws only when the level moves
 * by a whole dB.
 */
export const LaneMeter = memo(function LaneMeter({ row, stem, enabled, sounds }: { row: number; stem: StemId; enabled: boolean; sounds: boolean }) {
  const reading = useTransport((t) => {
    const level = t?.levels?.[stem];
    return level ? `${Math.round(level.rms)}|${Math.round(level.peak)}` : "";
  });
  const [rms, peak] = reading ? reading.split("|").map(Number) : [-Infinity, -Infinity];
  const at = (db: number): CSSProperties => ({ transform: `scaleY(${meterFraction(db)})` });
  return (
    <div data-lane-meter={stem} aria-hidden="true" title={reading ? `${stemWord(stem)} ${peak} dB peak` : `${stemWord(stem)} silent`} className="relative overflow-hidden" style={{ gridColumn: 2, gridRow: row, background: headOf(stem, enabled, sounds) }}>
      {reading ? (
        <>
          <span className="absolute inset-0 origin-bottom" style={{ ...at(rms!), background: STEM_COLORS[stem] }} />
          <span className="absolute inset-x-0 h-0.5" style={{ bottom: `calc(${meterFraction(peak!) * 100}% - 2px)`, background: "#ffffff" }} />
        </>
      ) : null}
    </div>
  );
});

/**
 * One lane's waveform on a canvas at the screen's density, drawn as one filled shape like Live's: a
 * column per device pixel, each the loudest peak of its beats (domain/waves.ts, which goes smoothly
 * between peaks when zoomed in past them), mirrored about the middle, over faint bar lines. With LOOP
 * on, what lies outside the loop is drawn at 40 %. A stem that does not go to Live is hollow: its colour
 * says it is heard, its body that it goes. Redrawn on the next frame when the view,
 * the peaks, the colour, the loop or the size change; never reads layout while it paints.
 */
export const LaneCanvas = memo(function LaneCanvas({ row, stem, source, view, sounds, send, loop }: { row: number; stem: StemId; source: PeakSource | null; view: View; sounds: boolean; send: boolean; loop: Region | null }) {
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
      const shape = (from: number, to: number, alpha = 1) => {
        ctx.beginPath();
        ctx.moveTo(from, mid);
        for (let x = from; x < to; x++) ctx.lineTo(x + 0.5, mid - Math.max(0.5 * dpr, (cols[x] ?? 0) * reach));
        for (let x = to - 1; x >= from; x--) ctx.lineTo(x + 0.5, mid + Math.max(0.5 * dpr, (cols[x] ?? 0) * reach));
        ctx.closePath();
        ctx.globalAlpha = send ? alpha : alpha * 0.2;
        ctx.fill();
        if (send) return;
        ctx.globalAlpha = alpha * 0.8;
        ctx.stroke();
      };
      ctx.fillStyle = ctx.strokeStyle = sounds ? STEM_COLORS[stem] : SILENT;
      ctx.lineWidth = dpr;
      if (!loop) return shape(0, w);
      const a = Math.max(0, Math.min(w, Math.round(((loop.startBeat - view.startBeat) / view.beats) * w)));
      const b = Math.max(0, Math.min(w, Math.round(((loop.endBeat - view.startBeat) / view.beats) * w)));
      if (a > 0) shape(0, a, 0.4);
      if (b < w) shape(b, w, 0.4);
      if (b > a) shape(a, b);
    });
    return () => cancelAnimationFrame(frame);
  }, [source, view, sounds, send, stem, loop, width, height]);
  return (
    <div ref={box} data-lane={stem} className="relative min-h-0 min-w-0 overflow-hidden" style={{ gridColumn: 3, gridRow: row, background: bodyOf(stem, !!source, sounds) }}>
      <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 h-full w-full" />
    </div>
  );
});
