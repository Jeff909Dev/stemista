import type { StemId } from "@shared/contract";
import type { Render, Song } from "@shared/engine-api";
import { useMemo, useRef } from "react";
import { freeBars } from "../../domain/finding";
import { makeBeatToSec } from "../../domain/grid";
import { shiftLabel } from "../../domain/keys";
import { stemPitched } from "../../domain/lock";
import { barsLabel } from "../../domain/loop";
import { isActive } from "../../domain/queue";
import { songExtent, spanLabel } from "../../domain/view";
import type { PeakSource } from "../../domain/waves";
import { stemWord } from "../../state/controller";
import { audible, currentRender, dragSource, isSoundingHere, keyPlanOf, soloOf, songOf, startMark, type DragSource } from "../../state/derive";
import { peaksKey, valueOf } from "../../state/model";
import { useApp, useAppState } from "../../state/use-app";
import { Button } from "../controls/controls";
import { Minus, Plus } from "../icons";
import { Notices } from "../notices";
import { COLUMNS, surfaceOf } from "../row";
import { LaneCanvas, LaneHeader, LaneMeter } from "./lane";
import { Overview } from "./overview";
import { LANE_GAP, RULER_H, TimelineSurface } from "./surface";
import { LoopTools, Transport } from "./transport";
import { useZoomInput } from "./use-zoom-input";

const FOUR: StemId[] = ["vocals", "drums", "bass", "other"];
const OVERVIEW_H = 55;

/**
 * The song itself, the biggest block of the window: PLAY beside the whole song, the loop's tools beside
 * the ruler it is drawn on, and one lane per stem, zoomed from one bar to the whole song. The wheel
 * zooms around the pointer (⌘ or Ctrl with it faster, and a pinch too); a sideways wheel or Shift with
 * the wheel pans. Loops are drawn with the mouse on the ruler and the lanes.
 */
export function Timeline() {
  const s = useAppState();
  const app = useApp();
  const { actions } = app;
  const song = songOf(s);
  const render = currentRender(s);
  const plan = keyPlanOf(s, song);
  const view = app.viewOf();
  const extent = song ? songExtent(song) : { startBeat: 0, endBeat: 64 };
  const stems = song ? song.stems.map((f) => f.stem) : FOUR;
  const solo = soloOf(s);
  const { mute, sendOff, pitchDrums, formant, loop, loopRegion } = s.options;
  const sounding = isSoundingHere(s);
  const cueBeat = startMark(s);
  const drag = dragSource(s);
  const sources = usePeakSources(song, render, s.peaks);
  const overview = useMemo(() => stems.flatMap((stem) => (sources[stem] ? [{ stem, source: sources[stem], sounds: audible(stem, mute, solo) }] : [])), [sources, mute, solo]); // eslint-disable-line react-hooks/exhaustive-deps
  const free = song ? freeBars(song) : [];
  const waiting = (valueOf(s.jobs) ?? []).some(isActive);

  // Wheel and pinch: listeners of their own on the grid, not passive (use-zoom-input.ts).
  const grid = useRef<HTMLDivElement>(null);
  useZoomInput(grid, view, extent, actions);

  const neutral = surfaceOf(null);
  const headCell = "flex min-w-0 items-center pr-2 pl-3";
  return (
    <section aria-label="Stems" className="relative mb-px min-h-0 flex-1">
      <div
        ref={grid}
        id="timeline-lanes"
        data-view={`${view.startBeat},${view.beats}`}
        data-span={song ? spanLabel(view.beats) : ""}
        className="grid h-full"
        style={{ gridTemplateColumns: COLUMNS, gridTemplateRows: `${OVERVIEW_H}px ${RULER_H}px repeat(${stems.length}, minmax(0,1fr))`, rowGap: LANE_GAP }}
      >
        <div className={`${headCell} gap-2`} style={{ background: neutral.head, gridColumn: 1, gridRow: 1 }}>
          <Transport />
        </div>
        <div style={{ background: neutral.head, gridColumn: 2, gridRow: 1 }} />
        <div className="flex min-w-0" style={{ background: neutral.body, gridColumn: 3, gridRow: 1 }}>
          <Overview extent={extent} view={view} stems={overview} loop={loopRegion} loopOn={loop} playing={sounding} free={free} enabled={!!song} />
          <span role="group" aria-label="Zoom" className="flex w-40 flex-none items-center gap-1 px-3">
            <Button ariaLabel="Zoom out" title="Zoom out (the wheel zooms around the mouse)" disabled={!song} onClick={() => actions.zoom(-1)} className="h-7 w-7">
              <Minus />
            </Button>
            <Button ariaLabel="Zoom in" title="Zoom in (the wheel zooms around the mouse)" disabled={!song} onClick={() => actions.zoom(1)} className="h-7 w-7">
              <Plus />
            </Button>
            <Button ariaLabel="Fit the whole song" title="The whole song" disabled={!song} onClick={actions.fit} className="h-7 flex-1">
              FIT
            </Button>
          </span>
        </div>
        <div className={`${headCell} gap-1`} style={{ background: neutral.head, gridColumn: 1, gridRow: 2 }}>
          <LoopTools />
        </div>
        <div style={{ background: neutral.head, gridColumn: 2, gridRow: 2 }} />
        {stems.map((stem, i) => (
          <LaneHeader
            key={`h-${stem}`}
            row={i + 3}
            stem={stem}
            enabled={!!song}
            send={!sendOff.includes(stem)}
            muted={mute.includes(stem)}
            soloed={solo.includes(stem)}
            sounds={audible(stem, mute, solo)}
            moves={plan && stemPitched(stem, pitchDrums) ? shiftLabel(plan.shift).replace(" st", "") : null}
            option={stem === "vocals" ? formant : stem === "drums" ? pitchDrums : null}
            {...gripOf(drag, stem)}
          />
        ))}
        {stems.map((stem, i) => (
          <LaneMeter key={`m-${stem}`} row={i + 3} stem={stem} enabled={!!song} sounds={audible(stem, mute, solo)} />
        ))}
        {stems.map((stem, i) => (
          <LaneCanvas key={`w-${stem}`} row={i + 3} stem={stem} source={sources[stem] ?? null} view={view} sounds={audible(stem, mute, solo)} send={!sendOff.includes(stem)} loop={loop ? loopRegion : null} />
        ))}
        <TimelineSurface view={view} extent={extent} loop={loopRegion} loopOn={loop} cueBeat={cueBeat} cueSet={s.cueBeat !== null || (loop && !!loopRegion)} enabled={!!song} playing={sounding} free={free} />
        {!song && s.songsLoaded && !waiting && (
          <button type="button" onClick={() => document.getElementById("yt-links")?.focus()} className="st-focus z-[1] cursor-pointer place-self-center rounded-[var(--stp-radius-sm)] border-0 bg-transparent px-3 py-1.5 text-[15px] font-medium text-[var(--st-soft)]" style={{ gridColumn: 3, gridRow: 3 }}>
            Paste a YouTube link
          </button>
        )}
      </div>
      <Notices />
    </section>
  );
}

/** A lane grip: whether it can drag, and what its title says (the stem, of the range SEND says). A loop is cut as the pointer comes, so its grip is lit before. */
function gripOf(drag: DragSource, stem: StemId): { canDrag: boolean; dragTitle: string | undefined } {
  const name = stemWord(stem);
  if (drag.status === "none") return { canDrag: false, dragTitle: undefined };
  if (drag.status === "failed") return { canDrag: false, dragTitle: `Cutting the loop failed: ${drag.error.message}` };
  if (drag.status === "ready" && !drag.files.some((f) => f.stem === stem)) return { canDrag: false, dragTitle: undefined };
  return { canDrag: true, dragTitle: drag.range ? `Drag bars ${barsLabel(drag.range)} of ${name} into Live, as a WAV on Live's grid` : `Drag ${name} into Live as a WAV on Live's grid` };
}

/**
 * Each stem's peaks as the lanes draw them: the loaded render's (its straight grid, what plays) once
 * they are in, else the source stem's through the song's beat map; none before either arrives.
 */
function usePeakSources(song: Song | null, render: Render | null, peaks: Record<string, number[]>): Partial<Record<StemId, PeakSource>> {
  const analysis = song?.analysis ?? null;
  const beatToSec = useMemo(() => (analysis ? makeBeatToSec(analysis) : null), [analysis]);
  return useMemo(() => {
    const out: Partial<Record<StemId, PeakSource>> = {};
    if (!song) return out;
    for (const { stem } of song.stems) {
      const fromRender = render ? peaks[peaksKey(song.id, stem, render.id)] : undefined;
      const fromSource = peaks[peaksKey(song.id, stem, null)];
      if (render && fromRender) out[stem] = { kind: "render", peaks: fromRender, firstBeat: render.firstBeat, beats: render.beats };
      else if (fromSource && beatToSec) out[stem] = { kind: "source", peaks: fromSource, durationSec: song.durationSec, beatToSec };
    }
    return out;
  }, [song, render, peaks, beatToSec]);
}
