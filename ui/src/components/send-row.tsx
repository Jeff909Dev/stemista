import { STEM_COLORS, type StemId } from "@shared/contract";
import { useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { fmtBpm, folderOf, plural } from "../domain/format";
import { sendStems } from "../domain/lock";
import { barsLabel } from "../domain/loop";
import type { Method, SendRange, SendStart, SendTarget } from "../domain/options";
import { dragSummary, sendSummary } from "../domain/send-words";
import { fileManager } from "../lib/platform";
import { currentRender, dragFiles, dragSource, sendBlock, sendRangeOf, setsLiveTo, songOf } from "../state/derive";
import type { State } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { BridgePopover, bridgeLook } from "./bridge";
import { Button, CONTROL, Segmented, TILE_OFF, Toggle } from "./controls/controls";
import { Folder, Grip } from "./icons";
import { NAME, Row, Spine, surfaceOf } from "./row";

const SCENE = "Session clips go in a new scene: this is for the Arrangement";

/**
 * The way out, the last row: what goes (the song or its loop), how it lands in Live, and the two ways
 * there: DRAG, the WAVs dropped anywhere, and SEND TO LIVE, tracks made on Live's grid. Amber when it can go.
 */
export function SendRow() {
  const s = useAppState();
  const { actions } = useApp();
  const o = s.options;
  const song = songOf(s);
  const range = sendRangeOf(s);
  const region = o.loopRegion;
  const block = sendBlock(s);
  const sending = block === "SENDING";
  const lit = !block || sending;
  const session = o.target === "session";
  return (
    <Row
      as="footer"
      height={57}
      surface={surfaceOf(lit ? "var(--accent)" : null)}
      spine={lit && <Spine color="var(--accent)" pulse={sending} />}
      headClass="items-center gap-3"
      head={
        <>
          <span className={NAME} style={{ color: lit ? "var(--accent)" : song ? "#ffffff" : "var(--st-label)" }}>
            SEND
          </span>
          <Segmented<SendRange>
            ariaLabel="What DRAG and SEND TO LIVE take"
            options={[
              { value: "song", label: "SONG", title: "The whole song goes" },
              { value: "loop", label: "LOOP", ariaLabel: region ? `Loop, bars ${barsLabel(region)}` : "Loop", title: region ? `Only the loop goes, bars ${barsLabel(region)}` : "Draw a loop on the lanes first", disabled: !region },
            ]}
            value={range ? "loop" : "song"}
            onChange={(sendRange) => actions.setOptions({ sendRange })}
            disabled={!song}
            fill
            className="flex-1"
          />
        </>
      }
    >
      <div className="flex h-full items-center justify-between px-3">
        <div role="group" aria-label="How SEND TO LIVE makes the tracks" className="flex items-center gap-3">
          <Segmented<SendTarget>
            ariaLabel="Send to"
            options={[
              { value: "arrangement", label: "ARRANGEMENT", title: "Clips on new tracks in the Arrangement" },
              { value: "session", label: "SESSION", title: range ? "Clips in a new scene, looped over the loop's bars" : "Clips in a new scene, looped over the song" },
            ]}
            value={o.target}
            onChange={(target) => actions.setOptions({ target })}
          />
          <Segmented<SendStart>
            ariaLabel="Start"
            options={[
              { value: "afterLast", label: "END", ariaLabel: "After the last clip", title: "After the set's last clip, on the next bar" },
              { value: "bar1", label: "BAR 1", title: "At bar 1 of the Arrangement" },
              { value: "playhead", label: "PLAYHEAD", title: "At the bar of Live's playhead" },
            ]}
            value={o.start}
            onChange={(start) => actions.setOptions({ start })}
            disabled={session}
            title={SCENE}
          />
          <Segmented<Method>
            ariaLabel="Send method"
            options={[
              { value: "print", label: "PRINT", title: "Stems rendered on a straight grid at this tempo and key" },
              { value: "warp", label: "WARP", title: "The original stems with a warp marker on every beat: Live stretches them" },
            ]}
            value={o.method}
            onChange={(method) => actions.setOptions({ method })}
          />
          <div className="flex gap-1">
            <Toggle on={o.atSelected} onChange={(atSelected) => actions.setOptions({ atSelected })} label="AT SELECTED" ariaLabel="Put the new tracks right after Live's selected track" title="On: the new tracks go right after Live's selected track. Off: after the last track." />
            <Toggle on={o.fullMix} onChange={(fullMix) => actions.setOptions({ fullMix })} label="FULL MIX" ariaLabel="Add the full mix as a muted track" />
            <Toggle
              on={o.locators}
              onChange={(locators) => actions.setOptions({ locators })}
              disabled={session}
              label="LOCATORS"
              ariaLabel={range ? "Add a locator at the loop's start" : "Add a locator every 16 bars of the song"}
              title={session ? SCENE : range ? `A locator at the clips' start, "Bars ${barsLabel(range).replace("–", "-")}"` : "A locator every 16 bars from the song's first downbeat"}
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <DragTile s={s} />
          <RevealButton s={s} />
          <SendButton s={s} block={block} />
        </div>
      </div>
    </Row>
  );
}

/**
 * DRAG: the stems whose send is on, of what SEND says, as WAVs into Live; the drag starts on the press.
 * A loop is cut as the pointer comes (some 100 ms, its colours beating meanwhile), so DRAG is lit before.
 */
function DragTile({ s }: { s: State }) {
  const { actions } = useApp();
  const song = songOf(s);
  const src = dragSource(s);
  const files = dragFiles(s);
  const range = "range" in src ? src.range : null;
  const going: StemId[] = song ? sendStems(song, s.options.sendOff) : [];
  const soon = src.status === "uncut" || src.status === "cutting";
  const can = soon ? going.length > 0 : files.length > 0;
  const [word, title] = ((): [string, string] => {
    if (src.status === "none" && src.why === "song") return ["NO SONG", "Pick a song: its stems drag from here"];
    if (src.status === "none") return ["NOT RENDERED", "The stems drag from here once they are rendered"];
    if (src.status === "failed") return ["CUT FAILED", `The loop was not cut: ${src.error.message}`];
    if (!can) return ["NO STEMS ON", "No stem is set to go: turn a send on in its lane"];
    return [dragSummary(going.length, range, song?.analysis.bars ?? 0), `Drag ${range ? `bars ${barsLabel(range)} of ` : ""}${plural(going.length, "stem").toLowerCase()} into Live, as WAVs on its grid`];
  })();
  return (
    <Button
      look="tile"
      ariaLabel={`Drag to Live: ${word}`}
      aria-busy={src.status === "cutting" || undefined}
      title={title}
      disabled={!can}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => e.button === 0 && can && actions.drag()}
      onClick={(e: MouseEvent<HTMLButtonElement>) => e.detail === 0 && can && actions.drag()}
      className="h-10 w-[68px] gap-2"
      style={{ cursor: "grab" }}
    >
      <Grip />
      <span className="flex flex-col gap-[5px] leading-none">
        DRAG
        {/* The stems that go, in their lanes' colours. */}
        <span aria-hidden="true" className="flex w-[30px] gap-0.5" style={{ animation: src.status === "cutting" ? "st-pulse 1.2s ease-in-out infinite" : undefined }}>
          {going.map((stem) => (
            <span key={stem} className="h-1 flex-1" style={{ background: can ? STEM_COLORS[stem] : "var(--st-led-off)" }} />
          ))}
          {!going.length && <span className="h-1 flex-1" style={{ background: "var(--st-led-off)" }} />}
        </span>
      </span>
    </Button>
  );
}

/** The WAVs in Finder (File Explorer on Windows): the loop's once they are cut, else the render's. */
function RevealButton({ s }: { s: State }) {
  const { actions } = useApp();
  const src = dragSource(s);
  const clip = src.status === "ready" && src.range ? src.files[0]?.file : undefined;
  const file = clip ?? currentRender(s)?.files[0]?.file;
  return (
    <Button
      look="tile"
      ariaLabel={`Show the WAVs in ${fileManager()}`}
      title={!file ? "The stems' WAVs show here once rendered" : clip ? `Show the loop's WAVs in ${fileManager()}` : `Show the stems' WAVs in ${fileManager()}`}
      disabled={!file}
      onClick={() => file && actions.reveal(folderOf(file))}
      className="h-10 w-10 flex-col gap-[5px]"
    >
      <Folder />
      <span className="text-[10px] leading-none">WAV</span>
    </Button>
  );
}

/** SEND TO LIVE: tracks made in Live, on its grid. While the bridge is what is missing, it is the way to fix it. */
function SendButton({ s, block }: { s: State; block: string | null }) {
  const { actions } = useApp();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const o = s.options;
  const song = songOf(s);
  const tracks = (song ? sendStems(song, o.sendOff).length : 0) + (o.fullMix ? 1 : 0);
  const sending = block === "SENDING";
  const look = bridgeLook(s);
  const fix = block === "NO BRIDGE" && look.trouble;
  // The help closes with what it helps with: the next time the bridge goes, it waits to be asked for.
  if (open && !fix) setOpen(false);
  const tempo = setsLiveTo(s);
  const said = sending ? `MAKING ${plural(tracks, "TRACK")} IN LIVE` : (block ?? sendSummary({ tracks, range: sendRangeOf(s), target: o.target, start: o.start }));
  const side = tempo === null ? "" : `; it sets Live to ${fmtBpm(tempo)} BPM`;
  const style = sending ? { background: "var(--tile)", color: "#ffffff" } : fix ? { background: "var(--tile)", color: "#ffffff" } : block && !sending ? TILE_OFF : { backgroundImage: "var(--stp-amber-grad)", color: "#1a0f00" };
  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => (fix ? setOpen((v) => !v) : void actions.sendToLive())}
        disabled={!!block && !fix}
        aria-busy={sending || undefined}
        aria-haspopup={fix ? "dialog" : undefined}
        aria-expanded={fix ? open : undefined}
        aria-label={fix ? `Send to Live needs the bridge: ${look.label.toLowerCase()}` : `Send to Live: ${said}${side}`}
        title={fix ? look.title : block ? `Send to Live: ${said.toLowerCase()}` : `Make the tracks in Live, on its grid: ${said.toLowerCase()}${side}`}
        className="st-press st-focus relative flex h-10 w-[148px] shrink-0 flex-col items-center justify-center gap-1 rounded-[var(--stp-radius-sm)] p-0"
        style={style}
      >
        {fix || (block && !sending) ? <span className={CONTROL}>{fix ? look.label : block}</span> : <span className={`${NAME} leading-none`}>{sending ? "SENDING…" : "SEND TO LIVE"}</span>}
        {sending && <span aria-hidden="true" className="st-going absolute inset-x-0 bottom-0 h-[3px] rounded-b-[var(--stp-radius-sm)]" />}
        {!block && tempo !== null && (
          <span data-send-sub className="font-mono text-[11px] leading-none font-medium whitespace-nowrap">
            SETS LIVE TO {fmtBpm(tempo)}
          </span>
        )}
      </button>
      {open && fix && <BridgePopover anchor={button} onClose={() => setOpen(false)} />}
    </>
  );
}
