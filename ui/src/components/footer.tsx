import { STEM_COLORS } from "@shared/contract";
import type { PointerEvent, MouseEvent } from "react";
import { folderOf, plural } from "../domain/format";
import { sendStems } from "../domain/lock";
import { barsLabel } from "../domain/loop";
import type { Method, SendRange, SendStart, SendTarget } from "../domain/options";
import { charsIn, dragWordings, fitWords, sendWordings } from "../domain/send-words";
import { currentRender, dragFiles, dragSource, loopMissing, sendBlock, sendRangeOf, songOf } from "../state/derive";
import type { State } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { Button, DISABLED_STYLE, Label, Segmented, Toggle } from "./controls/controls";
import { Export, Grip } from "./icons";
import { fileManager } from "../lib/platform";

const SEG = { height: 28 as const, fontSize: 11 as const, padX: 10, tracking: "0.06em" };
/** Both zones share these rows, so the left's two rows line up with SEND and with the two ways out. */
const ROWS = { gridTemplateRows: "28px 40px", rowGap: 4 };
/** The two ways out, CSS px: their second lines are worded to fit these widths (send-words.ts). */
const DRAG_W = 208;
const SEND_W = 340;
/** DRAG's text column: the tile less its padding (12 each side), the grip (10) and the gap after it (10). */
const DRAG_CHARS = charsIn(DRAG_W - 12 - 12 - 10 - 10);
/** SEND TO LIVE's text: the button less its padding (12 each side). */
const SEND_CHARS = charsIn(SEND_W - 24);

/**
 * The send bar, the one place that sends. On the left what only SEND TO LIVE uses: TO and START, AS
 * (PRINT or WARP) and the three toggles. On the right, under SEND SONG / LOOP (the range both take),
 * the two ways out: DRAG (the WAVs, dropped anywhere in Live) and SEND TO LIVE (tracks made on Live's
 * grid), with the WAV folder between them.
 */
export function Footer() {
  const s = useAppState();
  const { actions } = useApp();
  const o = s.options;
  const song = songOf(s);
  const range = sendRangeOf(s);
  const region = o.loopRegion;
  return (
    <footer
      className="flex h-[84px] flex-none items-center justify-between gap-6 px-3"
      style={{ borderTop: "1px solid #000", backgroundImage: "var(--dfx-footer-grad)", boxShadow: "inset 0 1px 0 rgba(255,255,255,.04)" }}
    >
      <div role="group" aria-label="How SEND TO LIVE makes the tracks" className="grid items-center gap-x-2" style={{ ...ROWS, gridTemplateColumns: "auto auto" }}>
        <Label className="justify-self-end">TO</Label>
        <div className="flex items-center gap-3">
          <Segmented<SendTarget>
            ariaLabel="Send to"
            options={[
              { value: "arrangement", label: "ARRANGEMENT", title: "Clips on new tracks in the Arrangement" },
              { value: "session", label: "SESSION", title: range ? "Clips in a new scene, looped over the loop's bars" : "Clips in a new scene, looped over the song" },
            ]}
            value={o.target}
            onChange={(t) => actions.setOptions({ target: t })}
            {...SEG}
          />
          <span className="flex items-center gap-2">
            <Label>START</Label>
            <Segmented<SendStart>
              ariaLabel="Start"
              options={[
                { value: "afterLast", label: "AFTER LAST", title: "After the set's last clip, on the next bar" },
                { value: "bar1", label: "BAR 1", title: "At bar 1 of the Arrangement" },
                { value: "playhead", label: "PLAYHEAD", title: "At the bar of Live's playhead" },
              ]}
              value={o.start}
              onChange={(st) => actions.setOptions({ start: st })}
              dim={o.target === "session" ? "Session clips go in a new scene: START is for the Arrangement" : undefined}
              {...SEG}
            />
          </span>
        </div>
        <Label className="justify-self-end">AS</Label>
        <div className="flex items-center gap-3">
          <Segmented<Method>
            ariaLabel="Send method"
            options={[
              { value: "print", label: "PRINT", title: "Send stems rendered on a straight grid, their clip warp pinned" },
              { value: "warp", label: "WARP", title: "Send the original stems with a warp marker on every beat: Live stretches" },
            ]}
            value={o.method}
            onChange={(m) => actions.setOptions({ method: m })}
            {...SEG}
          />
          <div className="flex gap-1.5">
            <Toggle on={o.atSelected} onChange={(on) => actions.setOptions({ atSelected: on })} label="AT SELECTED" ariaLabel="Put the new tracks right after Live's selected track" title="On: the new tracks go right after Live's selected track. Off: after the last track." />
            <Toggle on={o.fullMix} onChange={(on) => actions.setOptions({ fullMix: on })} label="FULL MIX" ariaLabel="Add the full mix as a muted track" />
            <Toggle
              on={o.locators}
              onChange={(on) => actions.setOptions({ locators: on })}
              label="LOCATORS"
              ariaLabel={range ? "Add a locator at the loop's start" : "Add a locator every 16 bars of the song"}
              title={range ? `One locator at the clips' start, named "Bars ${barsLabel(range).replace("–", "-")}" (Arrangement)` : "A locator every 16 bars from the song's first downbeat (Arrangement)"}
            />
          </div>
        </div>
      </div>

      <div className="grid items-center gap-x-2" style={{ ...ROWS, gridTemplateColumns: `${DRAG_W}px 40px ${SEND_W}px` }}>
        <div className="col-span-3 flex items-center gap-2">
          <Label>SEND</Label>
          <Segmented<SendRange>
            ariaLabel="What DRAG and SEND TO LIVE take"
            options={[
              { value: "song", label: "SONG", title: "DRAG and SEND TO LIVE take the whole song" },
              {
                value: "loop",
                label: region ? `LOOP ${barsLabel(region)}` : "LOOP",
                ariaLabel: region ? `Loop, bars ${barsLabel(region)}` : "Loop",
                title: region ? `DRAG and SEND TO LIVE take only bars ${barsLabel(region)}, the loop drawn on the ruler` : "Draw a loop on the ruler first",
                disabled: !region,
              },
            ]}
            value={range ? "loop" : "song"}
            onChange={(r) => actions.setOptions({ sendRange: r })}
            disabled={!song}
            fill
            className="flex-1"
            {...SEG}
          />
        </div>
        <DragTile s={s} />
        <RevealButton s={s} />
        <SendButton s={s} />
      </div>
    </footer>
  );
}

/** DRAG: the stems whose LED is on, of the range SEND says, as WAVs into Live; the drag starts on the press. */
function DragTile({ s }: { s: State }) {
  const { actions } = useApp();
  const song = songOf(s);
  const src = dragSource(s);
  const files = dragFiles(s);
  const range = src.status === "ready" ? src.range : null;
  const missing = loopMissing(s);
  const going = song ? sendStems(song, s.options.sendOff) : [];
  const stemsOn = going.length;
  const can = files.length > 0;
  let sub: string;
  let full: string | null = null;
  let title: string;
  if (src.status === "none" && src.why === "song") [sub, title] = ["NO SONG", "Pick a song: its stems drag from here"];
  else if (src.status === "none") [sub, title] = [s.render.status === "failed" ? "NOT RENDERED" : "RENDERING…", "The stems drag from here once they are rendered"];
  else if (src.status === "cutting") [sub, title] = ["CUTTING…", "Cutting the loop…"];
  else if (src.status === "failed")
    [sub, title] = ["CUT FAILED", `Cutting the loop failed: ${src.error.message}${src.error.fix ? ` ${src.error.fix}` : ""} It is cut again when the loop or the render changes.`];
  else if (!stemsOn) [sub, title] = ["NO STEMS ON", "Every send LED is off: turn one on to drag it"];
  else {
    const wordings = dragWordings(files.length, range, missing, song?.analysis.bars ?? null);
    full = wordings[0]!;
    sub = fitWords(wordings, DRAG_CHARS);
    const what = range ? `Bars ${barsLabel(range)} of the ${plural(files.length, "stem").toLowerCase()}` : `The ${plural(files.length, "stem").toLowerCase()}`;
    title = `${what} with their LED on, dragged into Live as WAVs on its grid${missing ? ". No loop is drawn, so the whole song goes" : ""}`;
  }
  return (
    <Button
      ariaLabel={`Drag to Live: ${full ?? sub}`}
      title={title}
      disabled={!can}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => e.button === 0 && can && actions.drag()}
      onClick={(e: MouseEvent<HTMLButtonElement>) => e.detail === 0 && can && actions.drag()}
      className="h-10 justify-start gap-2.5 px-3"
      style={can ? { cursor: "grab" } : undefined}
    >
      <Grip color={can ? "var(--st-label)" : "var(--dfx-disabled)"} />
      <span className="flex flex-col items-start gap-0.5 whitespace-nowrap font-mono">
        <span className="flex items-center gap-2">
          <span className="text-[12px] font-bold tracking-[0.12em]">DRAG</span>
          {/* The stems that go, in their lanes' colours. */}
          <span aria-hidden="true" className="flex gap-[3px]">
            {going.map((stem) => (
              <span key={stem} className="h-1.5 w-1.5 rounded-[1px]" style={{ background: can ? STEM_COLORS[stem] : "var(--dfx-disabled)" }} />
            ))}
          </span>
        </span>
        <span data-drag-sub className="text-[11px] font-medium tracking-[0.04em]" style={can ? { color: "var(--st-label)" } : undefined}>
          {sub}
        </span>
      </span>
    </Button>
  );
}

/** The WAVs in Finder (File Explorer on Windows): the loop's clips with SEND LOOP once they are cut, else the render's. */
function RevealButton({ s }: { s: State }) {
  const { actions } = useApp();
  const render = currentRender(s);
  const src = dragSource(s);
  const clip = src.status === "ready" && src.range ? src.files[0]?.file : undefined;
  const file = clip ?? render?.files[0]?.file;
  return (
    <Button
      ariaLabel={`Show the WAVs in ${fileManager()}`}
      title={!file ? "The stems' WAVs show here once rendered" : clip ? `Show the loop's WAVs in ${fileManager()}` : `Show the rendered WAV stems in ${fileManager()}`}
      disabled={!file}
      onClick={() => file && actions.reveal(folderOf(file))}
      className="h-10 w-10"
    >
      <Export color={file ? "var(--foreground)" : "var(--dfx-disabled)"} />
    </Button>
  );
}

/** SEND TO LIVE: tracks made in Live on its grid, of the range SEND says. Amber is its alone. */
function SendButton({ s }: { s: State }) {
  const { actions } = useApp();
  const o = s.options;
  const song = songOf(s);
  const range = sendRangeOf(s);
  const missing = loopMissing(s);
  const count = song ? sendStems(song, o.sendOff).length : 0;
  const block = sendBlock(s);
  const sending = s.send.status === "sending";
  const wordings = sendWordings({ stems: count, range, loopMissing: missing, target: o.target, start: o.start });
  const sub = sending ? `MAKING ${plural(count + (o.fullMix ? 1 : 0), "TRACK")} IN LIVE` : block && block !== "SENDING" ? block : fitWords(wordings, SEND_CHARS);
  const full = sending || (block && block !== "SENDING") ? sub : wordings[0]!;
  const off = !!block && !sending;
  return (
    <button
      type="button"
      onClick={() => void actions.sendToLive()}
      disabled={off || sending}
      aria-busy={sending || undefined}
      aria-label={`Send to Live: ${full}`}
      title={off ? `Send to Live: ${sub.toLowerCase()}` : `Make the tracks in Live, on its grid: ${full.toLowerCase()}${missing ? " (no loop is drawn, so the whole song goes)" : ""}`}
      className="flex h-10 shrink-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[var(--stp-radius-sm)] px-3 outline-none hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:hover:brightness-100"
      style={{
        width: SEND_W,
        ...(off
          ? DISABLED_STYLE
          : sending
            ? { backgroundImage: "linear-gradient(180deg,#c98a1c,#b87d0f)", color: "#1a0f00", boxShadow: "inset 0 1px 0 rgba(255,255,255,.2), 0 1px 0 rgba(0,0,0,.9)" }
            : { backgroundImage: "var(--stp-amber-grad)", color: "#1a0f00", boxShadow: "inset 0 1px 0 rgba(255,255,255,.35), 0 1px 0 rgba(0,0,0,.9)" }),
      }}
    >
      <span className="font-mono text-[13px] font-bold tracking-[0.12em]">{sending ? "SENDING…" : "SEND TO LIVE"}</span>
      <span data-send-sub className="whitespace-nowrap font-mono text-[11px] font-medium tracking-[0.04em]" style={off ? undefined : { color: "rgba(26,15,0,0.72)" }}>
        {sub}
      </span>
    </button>
  );
}
