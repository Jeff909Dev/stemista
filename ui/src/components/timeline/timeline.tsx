import type { LaunchQuantize, StemId } from "@shared/contract";
import type { Render, Song } from "@shared/engine-api";
import { useMemo, useRef } from "react";
import { fmtDrift } from "../../domain/format";
import { freeBars } from "../../domain/finding";
import { BEATS_PER_BAR, makeBeatToSec } from "../../domain/grid";
import { shiftLabel } from "../../domain/keys";
import { stemPitched } from "../../domain/lock";
import { barsLabel, regionLabel } from "../../domain/loop";
import { songExtent, spanLabel } from "../../domain/view";
import type { PeakSource } from "../../domain/waves";
import { audible, currentRender, dragSource, keyPlanOf, songOf, startMark, targetBpmOf, type DragSource } from "../../state/derive";
import { peaksKey } from "../../state/model";
import { useApp, useAppState } from "../../state/use-app";
import { Button, Label, Panel, Segmented, Toggle } from "../controls/controls";
import { Minus, PlayIcon, SmallPlus, StopIcon } from "../icons";
import { LaneCanvas, LaneHeader } from "./lane";
import { Overview } from "./overview";
import { playerStatus } from "./status";
import { TimelineSurface } from "./surface";
import { useZoomInput } from "./use-zoom-input";
import { stemWord } from "../../state/controller";

const LAUNCH_OPTIONS = [
  { value: "now" as LaunchQuantize, label: "NOW", title: "Start at once" },
  { value: "beat" as LaunchQuantize, label: "BEAT", title: "Start on Live's next beat" },
  { value: "bar" as LaunchQuantize, label: "BAR", title: "Start on Live's next bar line" },
];

/** The lanes' header column, CSS px. */
export const HEADER_W = 176;
const FOUR: StemId[] = ["vocals", "drums", "bass", "other"];

/**
 * The screen's answer to "how do my stems sound against my set, and which bars do I want?": the
 * transport, the whole song with its tempo (the overview), the ruler and one lane per stem, zoomed
 * from one bar to the whole song. The wheel zooms around the pointer (⌘ or Ctrl with it faster, and a
 * pinch too); a sideways wheel or Shift with the wheel pans. Loops are drawn with the mouse on the
 * ruler and lanes. Sending lives in the send bar below; each lane keeps its send LED and drag grip.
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
  const { mute, solo, sendOff, pitchDrums, launch, followHost, loop, loopRegion } = s.options;
  const player = s.plugin?.player ?? null;
  const sounding = !!player && !!song && player.songId === song.id && player.status !== "stopped";
  const status = playerStatus(s);
  const target = targetBpmOf(s, song);
  const cueBeat = startMark(s);
  const drag = dragSource(s);
  const startWord = loop && loopRegion ? "the loop's start" : "the start mark";

  const sources = usePeakSources(song, render, s.peaks);
  const overviewSources = useMemo(() => Object.values(sources), [sources]);

  // Wheel and pinch: listeners of their own on the grid, not passive (use-zoom-input.ts).
  const grid = useRef<HTMLDivElement>(null);
  useZoomInput(grid, view, extent, actions);

  const free = song ? freeBars(song) : [];

  return (
    <Panel ariaLabel="Stems" className="min-h-0 flex-1 gap-2 px-3 pt-0 pb-3">
      <div className="flex h-9 flex-none items-center gap-3">
        <Button
          ariaLabel={sounding ? "Stop stems" : "Play stems in sync with Live"}
          title={
            sounding
              ? "Stop the stems"
              : `Play the stems from ${startWord}, on Live's next ${launch === "now" ? "moment" : launch}${followHost ? `. With FOLLOW LIVE on, Live's play starts them from ${startWord} too, and its stop stops them` : ""}`
          }
          disabled={!render}
          onClick={actions.togglePlay}
          className="h-7 w-7"
        >
          {sounding ? <StopIcon /> : <PlayIcon color={render ? "var(--foreground)" : "var(--dfx-disabled)"} />}
        </Button>
        {status.failed ? (
          <button
            type="button"
            onClick={actions.retryRender}
            title={`${status.failed} Click to try again.`}
            className="flex cursor-pointer items-center gap-1.5 bg-transparent p-0 font-mono text-[11px] font-semibold tracking-[0.08em] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)]"
            style={{ color: status.ink }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: status.dot }} />
            {status.text} · RETRY
          </button>
        ) : (
          <span role="status" className="flex w-[84px] items-center gap-1.5 whitespace-nowrap font-mono text-[11px] font-semibold tracking-[0.08em]" style={{ color: status.ink }}>
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: status.dot }} />
            {status.text}
          </span>
        )}
        <span className="flex items-center gap-2">
          <Label>LAUNCH</Label>
          <Segmented<LaunchQuantize> ariaLabel="Launch" options={LAUNCH_OPTIONS} value={launch} onChange={actions.setLaunch} height={24} fontSize={11} padX={9} tracking="0.06em" />
        </span>
        <Toggle
          on={followHost}
          onChange={(on) => actions.setOptions({ followHost: on })}
          label="FOLLOW LIVE"
          ariaLabel="Follow Live's play and stop"
          title="On: Live's play and stop start and stop the stems, from the start mark"
        />
        <span className="flex min-w-0 items-center gap-2">
          <Toggle
            on={loop}
            onChange={actions.toggleLoop}
            disabled={!song}
            label="LOOP"
            ariaLabel={loopRegion ? `Loop ${regionLabel(loopRegion)}` : "Loop the bars on screen"}
            title={loopRegion ? "Loop the region drawn on the ruler (drag there to draw another)" : "Loop the bars on screen, or drag on the ruler to draw a loop"}
          />
          <span className="min-w-0 truncate font-mono text-[12px] font-medium text-[var(--foreground)]" data-loop-readout>
            {loopRegion ? regionLabel(loopRegion) : song ? "drag on the ruler" : ""}
          </span>
        </span>
        <div className="flex-1" />
        <span className="flex items-center gap-1" role="group" aria-label="Zoom">
          <Button look="chip" ariaLabel="Zoom out" title="Zoom out (the wheel zooms around the mouse: down out, up in)" disabled={!song} onClick={() => actions.zoom(-1)} className="h-6 w-6">
            <Minus color={song ? undefined : "var(--dfx-disabled)"} />
          </Button>
          <Button look="chip" ariaLabel="Zoom in" title="Zoom in (the wheel zooms around the mouse: down out, up in)" disabled={!song} onClick={() => actions.zoom(1)} className="h-6 w-6">
            <SmallPlus color={song ? undefined : "var(--dfx-disabled)"} />
          </Button>
          <Button look="chip" ariaLabel="Fit the whole song" title="The whole song" disabled={!song} onClick={actions.fit} className="h-6 px-2 font-mono text-[11px] font-semibold tracking-[0.07em]">
            FIT
          </Button>
          <span className="w-[62px] text-right font-mono text-[11px] text-[var(--st-soft)]" data-span>
            {song ? spanLabel(view.beats) : ""}
          </span>
        </span>
      </div>

      <div
        ref={grid}
        id="timeline-lanes"
        data-view={`${view.startBeat},${view.beats}`}
        className="grid min-h-0 flex-1"
        style={{ gridTemplateColumns: `${HEADER_W}px minmax(0,1fr)`, gridTemplateRows: `60px 22px repeat(${stems.length}, minmax(0,1fr))`, columnGap: 2, rowGap: 4 }}
      >
        <div className="flex min-w-0 flex-col justify-center gap-1.5 rounded-l-[var(--stp-radius-sm)] px-2.5 font-mono text-[10px] tracking-[0.1em]" style={{ background: "var(--display)" }}>
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[var(--st-label)]" title={free.length ? "Drift and the grid's confidence describe the bars outside the FREE ones" : "How far the song's tempo wanders from its average"}>
            <span aria-hidden="true" className="h-0.5 w-2.5 shrink-0" style={{ background: "var(--st-beats)" }} />
            {song ? `DRIFT ${fmtDrift(song.analysis.driftBpm)}` : "SONG TEMPO"}
            {free.length > 0 && <span className="text-[var(--st-dim)]">outside FREE</span>}
          </span>
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[var(--st-label)]">
            <span aria-hidden="true" className="h-0.5 w-2.5 shrink-0" style={{ background: "var(--st-ok)" }} />
            {s.options.tempoTarget === "live" ? "LIVE TEMPO" : "SONG TEMPO"}
          </span>
        </div>
        {song ? (
          <Overview
            extent={extent}
            view={view}
            sources={overviewSources}
            curve={song.analysis.tempoCurve}
            bars={song.analysis.bars}
            targetBpm={target}
            checkBar={render?.gridCheck.bar ?? null}
            loop={loopRegion}
            loopOn={loop}
            playing={sounding}
            free={free}
          />
        ) : (
          <div className="flex items-center rounded-r-[var(--stp-radius-sm)] px-3 text-[12px] text-[var(--st-label)]" style={{ background: "var(--display)" }}>
            The whole song shows here, with its tempo, once a song is picked.
          </div>
        )}
        <div className="flex items-center justify-between rounded-l-[var(--stp-radius-sm)] px-2.5 font-mono text-[10px] tracking-[0.16em] text-[var(--st-label)]" style={{ background: "var(--display)" }} title="Where PLAY starts: the loop's start with LOOP on, else the mark a click on the ruler or a lane sets">
          <span>START</span>
          <span data-start={song ? cueBeat : ""} className="text-[12px] font-medium tracking-normal text-[var(--foreground)]">{song ? `${Math.floor(cueBeat / BEATS_PER_BAR) + 1}.${(((cueBeat % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR) + 1}` : "—"}</span>
        </div>
        {stems.map((stem, i) => (
          <div key={`h-${stem}`} className="grid min-h-0" style={{ gridColumn: 1, gridRow: i + 3 }}>
            <LaneHeader
              stem={stem}
              enabled={!!song}
              send={!sendOff.includes(stem)}
              muted={mute.includes(stem)}
              soloed={solo.includes(stem)}
              sounds={audible(stem, mute, solo)}
              pitch={song && plan ? (stemPitched(stem, pitchDrums) ? shiftLabel(plan.shift) : "DRY") : "—"}
              {...gripOf(drag, stem)}
            />
          </div>
        ))}
        {stems.map((stem, i) => (
          <div key={`w-${stem}`} className="grid min-h-0 min-w-0" style={{ gridColumn: 2, gridRow: i + 3 }}>
            <LaneCanvas stem={stem} source={sources[stem] ?? null} view={view} sounds={audible(stem, mute, solo)} loop={loop ? loopRegion : null} />
          </div>
        ))}
        <TimelineSurface view={view} extent={extent} loop={loopRegion} loopOn={loop} cueBeat={cueBeat} enabled={!!song} playing={sounding} free={free} />
      </div>
    </Panel>
  );
}

/** A lane grip: whether it can drag now, and what its title says (the stem, of the range SEND says). */
function gripOf(drag: DragSource, stem: StemId): { canDrag: boolean; dragTitle: string | undefined } {
  const name = stemWord(stem);
  if (drag.status === "none") return { canDrag: false, dragTitle: undefined };
  if (drag.status === "cutting") return { canDrag: false, dragTitle: "Cutting the loop…" };
  if (drag.status === "failed") return { canDrag: false, dragTitle: `Cutting the loop failed: ${drag.error.message}` };
  if (!drag.files.some((f) => f.stem === stem)) return { canDrag: false, dragTitle: undefined };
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
