import { Fragment, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { barOfBeat } from "../../domain/grid";
import { barRegion, drawRegion, EDGE_PX, gestureOf, hitRegion, lengthLabel, moveRegion, regionLabel, resizeRegion, snapFloor, snapUnit, type Region } from "../../domain/loop";
import { bandLabelX, beatAtX, rulerMarks, xOfBeat, type Extent, type View } from "../../domain/view";
import { useApp, useTransport } from "../../state/use-app";
import { capturePointer, useSize } from "./use-size";

/** The ruler's height inside the surface, CSS px. */
export const RULER_H = 27;
/** The black line between the lanes, CSS px. */
export const LANE_GAP = 2;
/** A FREE band on the ruler: a faint fill under a hatch a tone above the ruler's ticks. */
const FREE_HATCH: CSSProperties = { backgroundColor: "rgba(255,255,255,0.025)", backgroundImage: "repeating-linear-gradient(135deg, rgba(255,255,255,0.15) 0 1px, transparent 1px 5px)" };
/** "FREE" in 9 px Geist Mono with its tracking and padding, CSS px. */
const FREE_LABEL_W = 29;

/** The loop's brace on the ruler, LOOP on and off. */
const BRACE_ON = "#e6e6ea";
const BRACE_OFF = "#5c5c65";

/** What a press took hold of: an edge of the loop, or its body on the ruler. */
type Hold = { kind: "resize"; edge: "start" | "end"; region: Region } | { kind: "move"; beat0: number; region: Region };
/** A press that has not moved is a click, wherever it is; moved, it draws a loop or drags what it holds. */
type Drag = { kind: "pending"; x0: number; beat0: number; hold: Hold | null } | { kind: "draw"; anchor: number } | Hold;

type Props = {
  view: View;
  extent: Extent;
  loop: Region | null;
  loopOn: boolean;
  /** Where PLAY starts, and whether it was set (by a click or the loop): unset, it is the first bar on screen and has no mark. */
  cueBeat: number;
  cueSet: boolean;
  enabled: boolean;
  playing: boolean;
  /** The engine's free-tempo bars: hatched on the ruler, "FREE" between its numbers when it fits. */
  free: [number, number][];
};

/**
 * The ruler and, under it, a clear layer over the lanes: where loops are drawn with the mouse. A drag
 * on the ruler or a lane draws a loop snapped to bars (to beats when fewer than 4 bars show); a drag
 * at its edges resizes it; on the ruler its body moves it; a double-click on the ruler loops that
 * bar; a press that does not move sets where playback starts. Mouse only: no keys are bound here.
 */
export function TimelineSurface({ view, extent, loop, loopOn, cueBeat, cueSet, enabled, playing, free }: Props) {
  const { actions } = useApp();
  const box = useRef<HTMLDivElement>(null);
  const { width } = useSize(box);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Region | null>(null);
  // The region the drag shows, for the release to commit: the state above may not have rendered yet
  // when the release comes (a quick flick sends its last move and its release in one go).
  const drawn = useRef<Region | null>(null);
  const show = (r: Region | null) => {
    drawn.current = r;
    setPreview(r);
  };
  const [cursor, setCursor] = useState<CSSProperties["cursor"]>("crosshair");
  const shown = preview ?? loop;
  const unit = snapUnit(view);
  const marks = rulerMarks(view, width);
  /** A bar number's stretch on the ruler, CSS px (10 px Geist Mono: 6 px a digit); a number cut by the right edge is left out. */
  // A number on the bar where the loop's start tab or the start mark sits moves past them.
  const marked = [shown && shown.startBeat >= view.startBeat ? xOfBeat(view, shown.startBeat, width) : null, cueSet ? xOfBeat(view, cueBeat, width) : null];
  const lead = (x: number) => (marked.some((m) => m !== null && Math.abs(m - x) < 1.5) ? 9 : 3);
  const numberSpan = (b: { bar: number; x: number }) => [b.x + lead(b.x), b.x + lead(b.x) + String(b.bar).length * 6] as const;
  /**
   * The loop's length, hung from its brace: in the gap between two numbers nearest the middle of what
   * shows of it, or, when no gap holds it, over the one number nearest the middle.
   */
  const length = shown ? lengthLabel(shown).toUpperCase() : "";
  const lengthSpan = ((): readonly [number, number] | null => {
    if (!shown || !width) return null;
    const a = Math.max(0, xOfBeat(view, shown.startBeat, width));
    const b = Math.min(width, xOfBeat(view, shown.endBeat, width));
    const w = length.length * 7.3 + 12;
    if (b - a < w + 20) return null;
    const middle = (a + b - w) / 2;
    const taken = marks.bars.filter((m) => m.label).map(numberSpan);
    const free = [a + 10, ...taken.map((t) => t[1] + 6)].filter((x) => x >= a + 8 && x + w <= b - 8 && !taken.some((t) => t[0] < x + w + 6 && t[1] > x));
    // In the widest reach of each gap, as near the middle as it goes.
    const nearest = free.map((x) => Math.max(x, Math.min(middle, Math.min(b - 8, ...taken.filter((t) => t[0] >= x).map((t) => t[0] - 6)) - w))).sort((p, q) => Math.abs(p - middle) - Math.abs(q - middle))[0];
    const over = taken.map((t) => (t[0] + t[1] - w) / 2).filter((x) => x >= a + 8 && x + w <= b - 8).sort((p, q) => Math.abs(p - middle) - Math.abs(q - middle))[0];
    const at = nearest ?? over ?? middle;
    return [at, at + w];
  })();
  const shownNumber = (b: { bar: number; x: number; label: boolean }) => {
    const [a, z] = numberSpan(b);
    return b.label && z <= width + 0.5 && !(lengthSpan && a < lengthSpan[1] && z > lengthSpan[0]);
  };
  /** Where the ruler's bar numbers are: a FREE label goes between them. */
  const numbers = marks.bars.filter(shownNumber).map(numberSpan);

  const where = (e: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    return { x, beat: beatAtX(view, x, r.width), ruler: e.clientY - r.top < RULER_H, edgeBeats: r.width > 0 ? (EDGE_PX / r.width) * view.beats : 0 };
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!enabled || e.button !== 0) return;
    const at = where(e);
    const hit = hitRegion(loop, at.beat, at.edgeBeats);
    let hold: Hold | null = null;
    if (loop && (hit === "start" || hit === "end")) hold = { kind: "resize", edge: hit, region: loop };
    else if (loop && hit === "body" && at.ruler) {
      hold = { kind: "move", beat0: at.beat, region: loop };
      setCursor("grabbing");
    }
    drag.current = { kind: "pending", x0: at.x, beat0: at.beat, hold };
    capturePointer(e.currentTarget, e.pointerId);
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!enabled) return;
    const at = where(e);
    let d = drag.current;
    if (!d) {
      const hit = hitRegion(loop, at.beat, at.edgeBeats);
      setCursor(hit === "start" || hit === "end" ? "col-resize" : hit === "body" && at.ruler ? "grab" : "crosshair");
      return;
    }
    if (d.kind === "pending") {
      if (gestureOf(at.x - d.x0, !!loop && !d.hold) === "click") return;
      drag.current = d = d.hold ?? { kind: "draw", anchor: d.beat0 };
    }
    if (d.kind === "draw") show(drawRegion(d.anchor, at.beat, unit, extent));
    else if (d.kind === "resize") show(resizeRegion(d.region, d.edge, at.beat, unit, extent));
    else show(moveRegion(d.region, at.beat - d.beat0, unit, extent));
  };

  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const hold = d.kind === "pending" ? d.hold : d;
    if (hold?.kind === "move") setCursor("grab");
    if (d.kind === "pending") {
      const beat = snapFloor(d.beat0, unit);
      // An edge let go where it was is still the loop's: with LOOP on, a click beside it does not leave the loop.
      const edge = loopOn && hold?.kind === "resize" ? hold.region : null;
      actions.cue(edge ? Math.max(edge.startBeat, Math.min(edge.endBeat - unit, beat)) : beat);
    } else if (drawn.current) actions.setLoopRegion(drawn.current);
    show(null);
  };

  const onDouble = (e: MouseEvent<HTMLDivElement>) => {
    if (!enabled) return;
    const at = where(e);
    if (!at.ruler) return;
    const bar = barRegion(barOfBeat(at.beat));
    actions.setLoopRegion({ startBeat: Math.max(extent.startBeat, bar.startBeat), endBeat: Math.min(extent.endBeat, bar.endBeat) });
  };

  const pct = (beat: number) => `${((beat - view.startBeat) / view.beats) * 100}%`;
  /** The part of a region on screen: left and width in percent of the lanes, clipped to the view. */
  const span = (r: Region) => {
    const a = Math.max(r.startBeat, view.startBeat);
    const b = Math.min(r.endBeat, view.startBeat + view.beats);
    return { left: pct(a), width: `${((b - a) / view.beats) * 100}%`, cutStart: a > r.startBeat, cutEnd: b < r.endBeat };
  };
  const inView = (beat: number) => beat >= view.startBeat && beat <= view.startBeat + view.beats;
  const band = shown && shown.endBeat > view.startBeat && shown.startBeat < view.startBeat + view.beats;
  const bandOn = !!preview || loopOn;

  return (
    <div
      ref={box}
      data-timeline-surface
      data-loop={loop ? `${loop.startBeat},${loop.endBeat}` : ""}
      data-start={cueBeat}
      role="group"
      aria-label="Loop and start: drag to draw a loop, drag its edges to resize it, click to set where playback starts"
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDoubleClick={onDouble}
      className="relative min-w-0 touch-none select-none"
      style={{ gridColumn: 3, gridRow: "2 / -1", cursor: enabled ? cursor : "default" }}
    >
      {/* The ruler */}
      <div aria-hidden="true" className="absolute inset-x-0 top-0 overflow-hidden" style={{ height: RULER_H, background: "var(--display)" }}>
        {free
          .filter(([a, b]) => b * 4 > view.startBeat && (a - 1) * 4 < view.startBeat + view.beats)
          .map(([a, b]) => {
            const r = span({ startBeat: (a - 1) * 4, endBeat: b * 4 });
            const lx = bandLabelX(Math.max(0, xOfBeat(view, (a - 1) * 4, width)), Math.min(width, xOfBeat(view, b * 4, width)), numbers, FREE_LABEL_W);
            return (
              <Fragment key={`free${a}`}>
                <span data-free-ruler={`${a}-${b}`} className="absolute top-0 bottom-0" style={{ left: r.left, width: r.width, ...FREE_HATCH }} />
                {lx !== null && (
                  <span data-free-label="ruler" className="absolute bottom-[9px] rounded-[2px] px-[2px] font-mono text-[11px] leading-[11px] font-semibold tracking-[0.1em] text-[var(--st-label)]" style={{ left: lx, background: "var(--display)" }}>
                    FREE
                  </span>
                )}
              </Fragment>
            );
          })}
        {marks.beats.map((x) => (
          <span key={`b${x}`} className="absolute bottom-0 w-px" style={{ left: x, height: 4, background: "#2a2a30" }} />
        ))}
        {marks.bars.map((b) => (
          <span key={`m${b.bar}`} className="absolute bottom-0" style={{ left: b.x }}>
            <span className="absolute bottom-0 w-px" style={{ height: b.label ? 10 : 6, background: b.label ? "#3a3a42" : "#2a2a30" }} />
            {shownNumber(b) && <span data-bar-number className="absolute bottom-[9px] font-mono text-[11px] leading-none whitespace-nowrap text-[var(--st-dim)]" style={{ left: lead(b.x) }}>{b.bar}</span>}
          </span>
        ))}
        {band && <LoopBand where="ruler" {...span(shown)} on={bandOn} veil />}
        {band && lengthSpan && (
          <span data-loop-readout title={regionLabel(shown)} className="absolute top-0 flex h-[17px] items-center justify-center rounded-b-[2px] font-mono text-[11px] leading-none font-bold tracking-[0.06em] whitespace-nowrap" style={{ left: lengthSpan[0], width: lengthSpan[1] - lengthSpan[0], background: bandOn ? BRACE_ON : BRACE_OFF, color: bandOn ? "#0a0a0c" : "#ffffff" }}>
            {length}
          </span>
        )}
        {enabled && cueSet && inView(cueBeat) && <span data-cue className="absolute top-0" style={{ left: pct(cueBeat), width: 0, height: 0, marginLeft: -4, borderLeft: "4px solid transparent", borderRight: "4px solid transparent", borderTop: "6px solid var(--st-soft)" }} />}
      </div>
      {/* Over the lanes: the loop, where playback starts, the playhead */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 overflow-hidden" style={{ top: RULER_H + LANE_GAP }}>
        {band && <LoopBand where="lanes" {...span(shown)} on={bandOn} veil={!!preview} />}
        {enabled && cueSet && !playing && inView(cueBeat) && <span data-playhead="cue" className="absolute top-0 bottom-0 w-px" style={{ left: pct(cueBeat), background: "var(--st-label)" }} />}
      </div>
      {playing && <Playhead view={view} />}
    </div>
  );
}

/** Where the stems are, amber, over the ruler and the lanes: from st_transport, at its 30 Hz. */
function Playhead({ view }: { view: View }) {
  const frac = useTransport((t) => {
    if (t?.songBeat == null) return null;
    const f = (t.songBeat - view.startBeat) / view.beats;
    return f < 0 || f > 1 ? null : Math.round(f * 4000) / 4000;
  });
  if (frac === null) return null;
  return <div aria-hidden="true" data-playhead="playing" className="pointer-events-none absolute top-0 bottom-0 w-px" style={{ left: `${frac * 100}%`, background: "var(--accent)" }} />;
}

/**
 * The loop on the ruler, filled, with a solid tab at each edge to take hold of; over the lanes, its
 * edges (and a veil while it is being drawn: the lanes dim what lies outside a loop that is set).
 * White and bright while LOOP is on, as its LED; dim while it is off. Teal stays the colour of what is
 * locked. An edge off screen draws no line nor tab.
 */
function LoopBand({ where, left, width, cutStart, cutEnd, on, veil }: { where: "ruler" | "lanes"; left: string; width: string; cutStart: boolean; cutEnd: boolean; on: boolean; veil: boolean }) {
  const ruler = where === "ruler";
  const edge = on ? (ruler ? BRACE_ON : "rgba(230,230,234,0.8)") : ruler ? BRACE_OFF : "#3a3a42";
  const shadows = [cutStart ? null : `inset 1px 0 0 ${edge}`, cutEnd ? null : `inset -1px 0 0 ${edge}`].filter(Boolean).join(", ");
  const fill = ruler ? (!veil ? "transparent" : on ? "rgba(230,230,234,0.14)" : "rgba(255,255,255,0.06)") : veil ? "rgba(230,230,234,0.05)" : on ? "rgba(230,230,234,0.035)" : "transparent";
  const tab = { background: edge, width: 6, height: 12 } as const;
  return (
    <span data-loop-band={where} className="absolute top-0 bottom-0" style={{ left, width, background: fill, boxShadow: shadows || undefined }}>
      {ruler && <span className="absolute inset-x-0 top-0 h-[3px]" style={{ background: edge }} />}
      {ruler && !cutStart && <span data-loop-handle="start" className="absolute top-0 left-0 rounded-br-[2px]" style={tab} />}
      {ruler && !cutEnd && <span data-loop-handle="end" className="absolute top-0 right-0 rounded-bl-[2px]" style={tab} />}
    </span>
  );
}
