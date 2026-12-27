import type { LaunchQuantize } from "@shared/contract";
import { doubleRegion, halveRegion, jumpRegion, regionLabel } from "../../domain/loop";
import { songExtent } from "../../domain/view";
import { currentRender, isSounding, isSoundingHere, songOf } from "../../state/derive";
import { useApp, useAppState } from "../../state/use-app";
import { Button, Segmented, Toggle } from "../controls/controls";
import { Left, PlayIcon, Right, StopIcon, Undo } from "../icons";
import { playerStatus } from "./status";

const LAUNCH = [
  { value: "now" as LaunchQuantize, label: "NOW", title: "PLAY starts at once" },
  { value: "beat" as LaunchQuantize, label: "BEAT", title: "PLAY starts on Live's next beat" },
  { value: "bar" as LaunchQuantize, label: "BAR", title: "PLAY starts on Live's next bar" },
];

/** PLAY, and when it starts: with Live's own play, and on what of Live's grid. */
export function Transport() {
  const s = useAppState();
  const { actions } = useApp();
  const { launch, followHost, loop, loopRegion } = s.options;
  const sounding = isSounding(s);
  const here = isSoundingHere(s);
  const armed = here && s.plugin?.player?.status === "armed";
  const from = loop && loopRegion ? "the loop's start" : s.cueBeat !== null ? "the start mark" : "the first bar on screen";
  const can = sounding || !!currentRender(s);
  return (
    <>
      <Button
        look="tile"
        ariaLabel={sounding ? "Stop stems" : "Play stems in sync with Live"}
        title={sounding ? "Stop the stems" : `Play the stems from ${from}${launch === "now" ? "" : `, on Live's next ${launch}`}`}
        disabled={!can}
        onClick={actions.togglePlay}
        className="h-10 w-10"
        style={sounding ? { background: "var(--foreground)", color: "var(--display)", animation: armed ? "st-blink 0.5s linear infinite" : undefined } : { background: "var(--tile-play)" }}
      >
        {sounding ? <StopIcon /> : <PlayIcon />}
      </Button>
      {/* What the player does, for a screen reader: the button, the lanes and the playhead show it. */}
      <span role="status" className="sr-only">
        {playerStatus(s).text}
      </span>
      <div className="flex w-[136px] flex-col gap-1">
        <Toggle size={24} on={followHost} onChange={(on) => actions.setOptions({ followHost: on })} label="FOLLOW LIVE" ariaLabel="Follow Live's play and stop" title={`On: Live's play and stop start and stop the stems, from ${from}`} />
        <Segmented<LaunchQuantize> size={24} padX={6} fill ariaLabel="Launch" options={LAUNCH} value={launch} onChange={actions.setLaunch} />
      </div>
    </>
  );
}

/** The loop's own row head, beside the ruler it is drawn on: on or off, its length, the bars next to it, and the one before. */
export function LoopTools() {
  const s = useAppState();
  const { actions } = useApp();
  const song = songOf(s);
  const { loop, loopRegion: r } = s.options;
  const e = song && r ? songExtent(song) : null;
  const tool = "h-6 w-6";
  return (
    <>
      <Toggle
        size={24}
        on={loop}
        onChange={actions.toggleLoop}
        disabled={!song}
        label="LOOP"
        ariaLabel={r ? `Loop ${regionLabel(r)}` : "Loop the bars on screen"}
        title={r ? `Loop bars ${regionLabel(r)}` : "Loop the bars on screen, or drag on the lanes to draw a loop"}
      />
      <div role="group" aria-label="Loop length and place" className="flex rounded-[var(--stp-radius-sm)]" style={{ background: "var(--well)" }}>
        <Button look="plain" ariaLabel="Move the loop back" title="Move the loop back by its length" disabled={!e || !jumpRegion(r!, -1, e)} onClick={() => actions.jumpLoop(-1)} className={tool}>
          <Left />
        </Button>
        <Button look="plain" ariaLabel="Half the loop" title="Half the loop" disabled={!e || !halveRegion(r!)} onClick={actions.halveLoop} className={tool}>
          ÷2
        </Button>
        <Button look="plain" ariaLabel="Double the loop" title="Twice the loop" disabled={!e || !doubleRegion(r!, e)} onClick={actions.doubleLoop} className={tool}>
          ×2
        </Button>
        <Button look="plain" ariaLabel="Move the loop on" title="Move the loop on by its length" disabled={!e || !jumpRegion(r!, 1, e)} onClick={() => actions.jumpLoop(1)} className={tool}>
          <Right />
        </Button>
      </div>
      <Button ariaLabel={s.lastLoop ? `Back to the loop before, ${regionLabel(s.lastLoop)}` : "Back to the loop before"} title={s.lastLoop ? `Back to bars ${regionLabel(s.lastLoop)}` : "The loop you had before comes back here"} disabled={!s.lastLoop} onClick={actions.lastLoop} className={tool}>
        <Undo />
      </Button>
    </>
  );
}
