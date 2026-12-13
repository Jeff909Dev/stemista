import type { GridFix, Key, KeyResult } from "@shared/engine-api";
import { useRef, useState } from "react";
import { freeBars } from "../domain/finding";
import { fmtBpm, fmtMs, fmtPercent, fmtStrength } from "../domain/format";
import { lockedInk } from "../domain/grid-ink";
import { camelot, keyLabel, sameKey, shiftLabel, SHIFT_MAX, SHIFT_MIN } from "../domain/keys";
import { stretchPercent } from "../domain/lock";
import type { KeyTarget, TempoTarget } from "../domain/options";
import { stemWord } from "../state/controller";
import { bridgeConnected, currentRender, hostBpmOf, keyPlanOf, liveOf, songOf } from "../state/derive";
import { useApp, useAppState } from "../state/use-app";
import { Button, ChipButton, Label, Segmented, Toggle } from "./controls/controls";
import { ArrowRight, Chevron, Left, Minus, Right, SmallPlus } from "./icons";
import { KeyPicker } from "./key-picker";
import { Popover } from "./overlay/popover";

const SEG = { height: 28 as const, fontSize: 11 as const, padX: 7, tracking: "0.05em" };
const SQUARE = "h-6 w-6";
/**
 * Both rows share the bar's columns (a subgrid), so they read as one table, source → target → where
 * the target comes from: the label, the song's value, the arrow and the target, the target's source,
 * then each row's own controls.
 */
const ROW = "col-span-full grid h-[50px] items-center";
const SUBGRID = { gridTemplateColumns: "subgrid" } as const;
/**
 * Each row's readout: one sunken display, its name over it (TEMPO, KEY) and under the name the song's
 * value → the target, the two in the bar's own columns so both rows' arrows line up.
 */
const DISPLAY = "col-span-2 grid h-[42px] content-center gap-y-1 rounded-[var(--stp-radius-sm)] px-3";
const DISPLAY_STYLE = { gridTemplateColumns: "subgrid", background: "var(--display)", boxShadow: "var(--stp-relief-down)" } as const;
/** The values the bar is about: the song's in the soft grey, the target in teal. */
const VALUE = "text-[20px] leading-none font-semibold tracking-[-0.015em] tabular-nums";
/** A neutral readout chip beside a value: the stretch, as the key's confidence chip. */
const CHIP = "flex h-[18px] items-center rounded-[var(--stp-radius-sm)] px-1.5 font-mono text-[11px] font-semibold tracking-[0.04em]";

const CONFIDENCE: Record<KeyResult["confidence"], { word: string; bg: string; fg: string }> = {
  high: { word: "HIGH", bg: "var(--st-ok-chip)", fg: "var(--st-ok-ink)" },
  medium: { word: "MEDIUM", bg: "#26262b", fg: "var(--foreground)" },
  low: { word: "LOW", bg: "var(--st-bad-chip)", fg: "var(--st-bad-ink)" },
};

/** The range GRID CHECK's cells show, ms either side of the grid line. */
const CHECK_RANGE_MS = 40;

/**
 * How the song locks to the set, in two rows: TEMPO (the song's tempo to the target, where the target
 * comes from, the grid's fixes and the grid check; how it is sent, PRINT or WARP, is the send bar's) and KEY (the song's key and how
 * sure the engine is, the key it moves to, where that comes from, the shift and its options).
 */
export function SyncBar() {
  return (
    <section
      aria-label="Sync"
      className="grid flex-none rounded-[var(--stp-radius-lg)] border border-[var(--border)] px-3"
      style={{ backgroundImage: "var(--stp-panel-grad)", gridTemplateColumns: "auto auto auto minmax(0,1fr)", columnGap: 8 }}
    >
      <TempoRow />
      <div className="col-span-full -mx-3 h-px" style={{ background: "var(--border)" }} />
      <KeyRow />
    </section>
  );
}

function TempoRow() {
  const s = useAppState();
  const { actions } = useApp();
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const song = songOf(s);
  const host = hostBpmOf(s);
  const render = currentRender(s);
  const { tempoTarget } = s.options;
  const songBpm = song?.analysis.bpm ?? null;
  const target = tempoTarget === "song" ? songBpm : host;
  const noGrid = !song || s.fixing.busy;
  const fix = (op: GridFix["op"]) => () => void actions.fixGrid(op);
  const check = render?.gridCheck ?? null;
  const stretch = songBpm !== null && target !== null ? fmtPercent(stretchPercent(target, songBpm)) : null;
  return (
    <div className={ROW} style={SUBGRID} role="group" aria-label="Tempo">
      <div className={DISPLAY} style={DISPLAY_STYLE}>
      <Label className="col-span-2 leading-none">TEMPO</Label>
      <span className="flex h-6 items-center gap-2 whitespace-nowrap" title={stretch ? `The stems stretch ${stretch}${song && freeBars(song).length ? "; the song's tempo is that of the bars outside the FREE ones" : ""}` : undefined}>
        <span className={`${VALUE} text-[var(--st-soft)]`}>{songBpm === null ? "—" : fmtBpm(songBpm)}</span>
        {stretch && (
          <span data-stretch className={CHIP} style={{ background: "#26262b", color: "var(--st-soft)" }}>
            {stretch}
          </span>
        )}
      </span>
      <span className="flex h-6 items-center gap-2 whitespace-nowrap">
        <ArrowRight />
        <span className={`${VALUE} text-[var(--st-ok)]`}>{target === null ? "—" : fmtBpm(target)}</span>
        <span className="font-mono text-[10px] tracking-[0.16em] text-[var(--st-label)]">BPM</span>
      </span>
      </div>
      <Segmented<TempoTarget>
        fill
        className="w-full"
        ariaLabel="Tempo target"
        options={[
          { value: "live", label: "LIVE", ariaLabel: `Live's tempo${host === null ? "" : `, ${fmtBpm(host)}`}`, title: "Render the stems at Live's tempo" },
          { value: "song", label: "SONG", ariaLabel: `The song's tempo${songBpm === null ? "" : `, ${fmtBpm(songBpm)}`}`, title: "Keep the song's tempo; SEND TO LIVE sets Live's tempo to it" },
        ]}
        value={tempoTarget}
        onChange={(t) => actions.setOptions({ tempoTarget: t })}
        {...SEG}
      />
      <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex items-center gap-1.5">
        <Label>GRID</Label>
        <Button look="chip" ariaLabel="Half tempo" title="The beats were found at double time: halve them" disabled={noGrid} onClick={fix("halve")} className="h-6 px-2 font-mono text-[11px] font-semibold">
          ×½
        </Button>
        <Button look="chip" ariaLabel="Double tempo" title="The beats were found at half time: double them" disabled={noGrid} onClick={fix("double")} className="h-6 px-2 font-mono text-[11px] font-semibold">
          ×2
        </Button>
      </span>
      <span className="flex items-center gap-1.5">
        <Label>BEAT 1</Label>
        <Button look="chip" ariaLabel="Downbeat one beat earlier" title="Bar 1 starts one beat earlier" disabled={noGrid} onClick={fix("downbeatEarlier")} className={SQUARE}>
          <Left color={noGrid ? "var(--dfx-disabled)" : undefined} />
        </Button>
        <Button look="chip" ariaLabel="Downbeat one beat later" title="Bar 1 starts one beat later" disabled={noGrid} onClick={fix("downbeatLater")} className={SQUARE}>
          <Right color={noGrid ? "var(--dfx-disabled)" : undefined} />
        </Button>
      </span>
      <div className="min-w-0 flex-1">{s.fixing.error && <span role="alert" className="block truncate text-[11px] text-[var(--st-bad)]" title={s.fixing.error.message}>{s.fixing.error.message}</span>}</div>
      <button
        ref={chip}
        type="button"
        disabled={!check}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={check ? `Grid check: locked within ${fmtMs(check.maxLockedMs)}, open the worst bar` : "Grid check: not rendered yet"}
        title={check ? "GRID CHECK: the worst bar, before and after the lock" : "The grid check comes with the render"}
        onClick={() => setOpen((o) => !o)}
        className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--stp-radius-sm)] px-2.5 font-mono text-[11px] font-semibold tracking-[0.06em] outline-none hover:brightness-125 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)] disabled:cursor-default"
        style={{ background: "var(--display)", boxShadow: "inset 0 0 0 1px var(--border)", color: check ? lockedInk(check.maxLockedMs) : "var(--dfx-disabled)" }}
      >
        {check ? `LOCKED ${fmtMs(check.maxLockedMs)}` : "NOT RENDERED"}
        <Chevron color="currentColor" />
      </button>
      </div>
      {open && check && song && (
        <Popover anchorRef={chip} onClose={() => setOpen(false)} role="dialog" ariaLabel="Grid check" align="end" className="w-[320px] p-3">
          <div className="flex flex-col gap-2">
            <span className="flex justify-between font-mono text-[11px] tracking-[0.12em] text-[var(--st-label)]">
              <span>GRID CHECK · BAR {check.bar}</span>
              <span>±{CHECK_RANGE_MS} ms</span>
            </span>
            <CheckRow label="UNLOCKED" ms={check.unlockedMs} tick="var(--st-beats)" />
            <CheckRow label="LOCKED" ms={check.lockedMs} tick="var(--st-ok)" ink={lockedInk(check.maxLockedMs)} />
            <p className="m-0 text-[11px] leading-[1.45] text-[var(--st-soft)]">
              The song's worst bar against a straight grid, then the onsets measured in the render. Up to 2 ms reads as locked; a flam is heard above 5 ms.
            </p>
            <span className="font-mono text-[11px] text-[var(--st-label)]">
              GRID CONFIDENCE {fmtStrength(song.analysis.gridConfidence)}
              {freeBars(song).length ? " · OUTSIDE THE FREE BARS" : ""}
            </span>
          </div>
        </Popover>
      )}
    </div>
  );
}

function CheckRow({ label, ms, tick, ink }: { label: string; ms: number[]; tick: string; ink?: string }) {
  const worst = ms.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  const value = label === "LOCKED" ? fmtMs(Math.max(...ms.map(Math.abs))) : fmtMs(worst, true);
  return (
    <div className="flex items-center gap-1.5" aria-label={`${label}: ${value}`} role="img">
      <span className="w-16 font-mono text-[11px] tracking-[0.1em] text-[var(--st-label)]">{label}</span>
      {ms.map((m, i) => (
        <div key={i} className="relative h-5 flex-1 rounded-[1px]" style={{ background: "#141417" }}>
          <div className="absolute top-0 bottom-0 left-1/2 w-px" style={{ background: "#34343b" }} />
          <div className="absolute top-[3px] bottom-[3px] w-0.5" style={{ left: `calc(50% + ${(Math.max(-1, Math.min(1, m / CHECK_RANGE_MS)) * 40).toFixed(1)}% - 1px)`, background: tick }} />
        </div>
      ))}
      <span className="w-12 text-right font-mono text-[11px] font-semibold whitespace-nowrap" style={{ color: ink ?? (Math.abs(worst) > 5 ? "var(--st-bad)" : "var(--st-soft)") }}>
        {value}
      </span>
    </div>
  );
}

function KeyRow() {
  const s = useAppState();
  const { actions } = useApp();
  const [songKeyOpen, setSongKeyOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const keyButton = useRef<HTMLButtonElement>(null);
  const targetAnchor = useRef<HTMLDivElement>(null);
  const song = songOf(s);
  const k = song?.analysis.key ?? null;
  const plan = keyPlanOf(s, song);
  const live = liveOf(s);
  const connected = bridgeConnected(s);
  const liveKeyNow = connected && live?.scaleMode && live.key ? live.key : null;
  const { keyTarget, manualKey, shift, formant, pitchDrums } = s.options;
  const chip = k ? (k.override ? { word: "SET BY YOU", bg: "#26262b", fg: "var(--foreground)" } : CONFIDENCE[k.confidence]) : null;
  const current = plan?.shift ?? 0;
  const noSong = !song;
  const setShift = (n: number) => actions.setOptions({ shift: Math.max(SHIFT_MIN, Math.min(SHIFT_MAX, n)) });
  const firstLabel = liveKeyNow ? (
    "LIVE KEY"
  ) : (
    <span className="flex items-center gap-1">
      {manualKey ? `MY KEY ${keyLabel(manualKey)}` : "PICK KEY"}
      <Chevron color="currentColor" />
    </span>
  );
  const agree = k ? k.votes.filter((v) => sameKey(v.key, k.detected)).length : 0;

  return (
    <div className={ROW} style={SUBGRID} role="group" aria-label="Key">
      <div className={DISPLAY} style={DISPLAY_STYLE}>
      <Label className="col-span-2 leading-none">KEY</Label>
      <button
        ref={keyButton}
        type="button"
        disabled={!k || s.fixing.busy}
        aria-haspopup="dialog"
        aria-expanded={songKeyOpen}
        aria-label={k ? `Song key ${keyLabel(k.key)}, ${k.override ? "set by you" : `confidence ${CONFIDENCE[k.confidence].word.toLowerCase()}`}: details and change` : "Song key"}
        title={k ? "The song's key: the second opinion, each stem's vote, and the key set by hand" : undefined}
        onClick={() => setSongKeyOpen((o) => !o)}
        className="-mx-1.5 flex h-6 shrink-0 cursor-pointer items-center gap-2 justify-self-start rounded-[var(--stp-radius-sm)] px-1.5 text-[var(--foreground)] outline-none hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)] disabled:cursor-default"
      >
        <span className={`${VALUE} text-[var(--st-soft)]`}>{k ? keyLabel(k.key) : "—"}</span>
        <span className="font-mono text-[11px] text-[var(--st-label)]">{k ? camelot(k.key) : ""}</span>
        {chip && k && (
          <span className={CHIP} style={{ background: chip.bg, color: chip.fg }}>
            {k.override ? chip.word : `${chip.word} ${fmtStrength(k.strength)}`}
          </span>
        )}
      </button>
      <span className="flex h-6 items-center gap-2 whitespace-nowrap" aria-label={plan ? `Plays in ${keyLabel(plan.result)}` : undefined}>
        <ArrowRight />
        <span className={`${VALUE} text-[var(--st-ok)]`}>{plan ? keyLabel(plan.result) : "—"}</span>
        <span className="font-mono text-[11px] text-[var(--st-label)]">{plan ? camelot(plan.result) : ""}</span>
      </span>
      </div>
      <div ref={targetAnchor} className="w-full">
        <Segmented<KeyTarget>
          fill
          className="w-full"
          ariaLabel="Key target"
          options={[
            {
              value: "live",
              label: firstLabel,
              ariaLabel: liveKeyNow ? `Live's key, ${keyLabel(liveKeyNow)}` : manualKey ? `Your key, ${keyLabel(manualKey)}: change` : "Pick the key to play in",
              title: liveKeyNow ? `Play in Live's Scale, ${keyLabel(liveKeyNow)}: the shortest move from the song's key` : `${connected ? "Live's Scale is off" : "No bridge to read Live's key"}: play in the key you pick`,
            },
            { value: "original", label: "ORIGINAL", title: "Keep the song's own key" },
          ]}
          value={keyTarget}
          onChange={(t) => {
            if (t !== keyTarget) actions.setOptions({ keyTarget: t, shift: null });
            if (t === "live" && !liveKeyNow) setPicking(true);
          }}
          {...SEG}
        />
      </div>
      <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex items-center gap-1.5">
        <Label>SHIFT</Label>
        <Button look="chip" ariaLabel="One semitone down" disabled={noSong || current <= SHIFT_MIN} onClick={() => setShift(current - 1)} className={SQUARE}>
          <Minus color={noSong || current <= SHIFT_MIN ? "var(--dfx-disabled)" : undefined} />
        </Button>
        <button
          type="button"
          disabled={noSong || shift === null}
          onClick={() => actions.setOptions({ shift: null })}
          aria-label={plan ? `Shift ${shiftLabel(current)}${plan.overridden ? ", set by hand: back to the key match" : ", the key match"}` : "Shift"}
          title={plan?.overridden ? `Set by hand; the key match moves ${shiftLabel(plan.auto)}. Click to go back to it.` : "The key match's move"}
          className="flex h-6 min-w-12 cursor-pointer items-center justify-center rounded-[var(--stp-radius-sm)] font-mono text-[12px] font-semibold outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)] disabled:cursor-default"
          style={{ background: "var(--display)", color: noSong ? "var(--dfx-disabled)" : "var(--foreground)", boxShadow: plan?.overridden ? "inset 0 0 0 1px var(--st-label)" : undefined }}
        >
          {plan ? shiftLabel(current) : "—"}
        </button>
        <Button look="chip" ariaLabel="One semitone up" disabled={noSong || current >= SHIFT_MAX} onClick={() => setShift(current + 1)} className={SQUARE}>
          <SmallPlus color={noSong || current >= SHIFT_MAX ? "var(--dfx-disabled)" : undefined} />
        </Button>
      </span>
      <div className="flex-1" />
      <span className="flex gap-1.5">
        <Toggle on={formant} onChange={(on) => actions.setOptions({ formant: on })} label="KEEP VOCAL FORMANT" ariaLabel="Keep the vocal's formants when it moves" />
        <Toggle on={pitchDrums} onChange={(on) => actions.setOptions({ pitchDrums: on })} label="PITCH DRUMS" ariaLabel="Move the drums with the key too" />
      </span>
      </div>
      {songKeyOpen && k && (
        <KeyPicker
          anchor={keyButton}
          title="Set the song's key"
          value={k.key}
          onClose={() => setSongKeyOpen(false)}
          onPick={(key: Key) => {
            setSongKeyOpen(false);
            keyButton.current?.focus({ preventScroll: true });
            void actions.fixKey(sameKey(key, k.detected) ? null : key);
          }}
          header={
            <div className="flex flex-col gap-1.5 border-b border-[var(--border)] pb-2">
              <span className="flex items-baseline justify-between gap-3">
                <span className="text-[12px] text-[var(--st-soft)]">
                  Found <span className="font-semibold text-[var(--foreground)]">{keyLabel(k.detected)}</span> <span className="font-mono text-[11px] text-[var(--st-label)]">{camelot(k.detected)}</span>
                </span>
                <span className="font-mono text-[11px] text-[var(--st-label)]">
                  {CONFIDENCE[k.confidence].word} · STRENGTH {fmtStrength(k.strength)}
                </span>
              </span>
              <span className="text-[12px] text-[var(--st-soft)]">
                Also{" "}
                {k.alternative ? (
                  <>
                    <span className="font-semibold text-[var(--foreground)]">{keyLabel(k.alternative.key)}</span> <span className="font-mono text-[11px] text-[var(--st-label)]">{camelot(k.alternative.key)} · {fmtStrength(k.alternative.strength)}</span>
                  </>
                ) : (
                  "no second key"
                )}
              </span>
              <span className="font-mono text-[11px] tracking-[0.06em] text-[var(--st-label)]">
                {agree}/{k.votes.length} STEMS AGREE
              </span>
              <span className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px]">
                {k.votes.map((v) => (
                  <span key={v.stem} style={{ color: sameKey(v.key, k.detected) ? "var(--st-soft)" : "var(--st-bad-ink)" }}>
                    {stemWord(v.stem)} {keyLabel(v.key)} {fmtStrength(v.strength)}
                  </span>
                ))}
              </span>
            </div>
          }
          footer={
            <div className="flex justify-end">
              <ChipButton
                disabled={!k.override}
                onClick={() => {
                  setSongKeyOpen(false);
                  void actions.fixKey(null);
                }}
                ariaLabel={`Use the key the engine found, ${keyLabel(k.detected)}`}
              >
                USE FOUND
              </ChipButton>
            </div>
          }
        />
      )}
      {picking && (
        <KeyPicker
          anchor={targetAnchor}
          title="Play in"
          value={manualKey}
          onClose={() => setPicking(false)}
          onPick={(key: Key) => {
            setPicking(false);
            actions.setOptions({ keyTarget: "live", manualKey: key, shift: null });
          }}
        />
      )}
    </div>
  );
}
