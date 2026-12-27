import type { GridFix, Key, KeyResult } from "@shared/engine-api";
import { useRef, useState, type ReactNode } from "react";
import { fmtBpm, fmtMs, fmtPercent, fmtStrength } from "../domain/format";
import { lockedInk } from "../domain/grid-ink";
import { camelot, keyLabel, sameKey, shiftLabel, SHIFT_MAX, SHIFT_MIN } from "../domain/keys";
import { liveKey, stretchPercent } from "../domain/lock";
import type { KeyTarget, TempoTarget } from "../domain/options";
import { stemWord } from "../state/controller";
import { bridgeConnected, hostBpmOf, keyPlanOf, liveOf, playBpmOf, setsLiveTo, songOf, targetBpmOf } from "../state/derive";
import { lockStatus, type LockStatus } from "../state/lock-status";
import { useApp, useAppState } from "../state/use-app";
import { Button, CONTROL, Segmented, Stepper } from "./controls/controls";
import { GridCheckPopover } from "./grid-check";
import { ArrowRight, Chevron, Left, Minus, Plus, Retry, Right } from "./icons";
import { KeyPicker } from "./key-picker";
import { NAME, Row, Spine, surfaceOf } from "./row";

const TONE: Record<LockStatus["tone"], string | null> = { ok: "var(--st-ok)", bad: "var(--st-bad)", idle: null };
const VALUE = "text-[24px] leading-none font-semibold tracking-[-0.015em] tabular-nums whitespace-nowrap";
const FACT = "font-mono text-[11px] font-medium whitespace-nowrap text-[var(--st-label)]";
const CONFIDENCE: Record<KeyResult["confidence"], string> = { high: "HIGH", medium: "MEDIUM", low: "LOW" };

/**
 * Whether the song sits in the set, and at what: its tempo and its key on the left of each arrow, the
 * ones it plays at on the right, and beside them only what changes them. Teal while it is locked.
 */
export function LockRow() {
  const status = lockStatus(useAppState());
  const color = TONE[status.tone];
  return (
    <Row label="Sync" height={72} surface={surfaceOf(color, 7)} headClass="flex-col justify-center gap-1.5" head={<LockHead status={status} />} spine={(color || status.busy) && <Spine color={color ?? "var(--st-label)"} pulse={status.busy} />}>
      <div className="grid h-full grid-cols-2">
        <Tempo />
        <div className="relative">
          <span aria-hidden="true" className="absolute inset-y-4 left-0 w-px" style={{ background: "rgba(255,255,255,0.08)" }} />
          <KeyHalf />
        </div>
      </div>
    </Row>
  );
}

function LockHead({ status }: { status: LockStatus }) {
  const { actions } = useApp();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { check } = status;
  const ink = TONE[status.tone] ?? "var(--foreground)";
  return (
    <>
      <span role="status" className={NAME} style={{ color: status.word === "NO SONG" ? "var(--st-label)" : ink }}>
        {status.word}
      </span>
      {status.error ? (
        <Button ariaLabel="Render again" title={`${status.error} Click to try again.`} onClick={actions.retryRender} className="h-6 gap-1.5 self-start px-2">
          <Retry />
          RETRY
        </Button>
      ) : (
        <button
          ref={trigger}
          type="button"
          disabled={!check}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={check ? `Grid check: worst beat ${fmtMs(check.maxLockedMs)} off, in bar ${check.bar}` : "Grid check: not rendered yet"}
          title={check ? "The worst beat against Live's grid: see the bar and the song's tempo" : "The grid is measured with the render"}
          onClick={() => setOpen((o) => !o)}
          className="st-press st-focus -ml-1.5 flex h-6 items-center gap-1 self-start rounded-[var(--stp-radius-sm)] px-1.5 font-mono text-[13px] font-semibold"
          style={{ color: !check ? "var(--dfx-disabled)" : status.word === "OFF GRID" ? "var(--st-bad-ink)" : lockedInk(check.maxLockedMs) === "var(--st-ok)" ? "#ffffff" : "var(--st-soft)" }}
        >
          {check ? `GRID ±${fmtMs(check.maxLockedMs)}` : "—"}
          {check && <Chevron />}
        </button>
      )}
      {open && check && <GridCheckPopover anchor={trigger} check={check} onClose={() => setOpen(false)} />}
    </>
  );
}

/** One half of the row: a name and one fact over the song's value, the arrow and what it plays at; its controls at the right. */
function Half({ name, fact, from, to, columns, children }: { name: string; fact: ReactNode; from: ReactNode; to: ReactNode; columns: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={name === "TEMPO" ? "Tempo" : "Key"} className="flex h-full items-center justify-between px-3">
      <div className="flex flex-col gap-1.5">
        <span className="flex h-4 items-center gap-2.5">
          <span className="font-mono text-[10px] font-medium tracking-[0.12em] text-[var(--st-label)]">{name}</span>
          {fact}
        </span>
        <span className="grid h-7 items-center" style={{ gridTemplateColumns: columns }}>
          {from}
          <span className="justify-self-center">
            <ArrowRight />
          </span>
          {to}
        </span>
      </div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

function Tempo() {
  const s = useAppState();
  const { actions } = useApp();
  const song = songOf(s);
  const host = hostBpmOf(s);
  const songBpm = song?.analysis.bpm ?? null;
  const target = song ? targetBpmOf(s, song) : host;
  const heard = playBpmOf(s, song);
  const changes = setsLiveTo(s);
  const off = !song || s.fixing.busy;
  const fix = (op: GridFix["op"]) => () => void actions.fixGrid(op);
  const stretch = songBpm !== null && target !== null ? fmtPercent(stretchPercent(target, songBpm)) : null;
  return (
    <Half
      name="TEMPO"
      columns="84px 32px 92px"
      fact={
        changes !== null && heard !== null ? (
          <span data-heard className={FACT} style={{ color: "var(--foreground)" }}>
            PLAYS AT {fmtBpm(heard)} UNTIL SENT
          </span>
        ) : (
          stretch && (
            <span data-stretch className={FACT} title={`The stems stretch ${stretch}`}>
              {stretch}
            </span>
          )
        )
      }
      from={<span className={VALUE}>{songBpm === null ? "—" : fmtBpm(songBpm)}</span>}
      to={
        <span className={VALUE} style={{ color: target === null ? "var(--dfx-disabled)" : "var(--st-ok)" }}>
          {target === null ? "—" : fmtBpm(target)}
        </span>
      }
    >
      <Segmented<TempoTarget>
        ariaLabel="Tempo target"
        options={[
          { value: "live", label: "LIVE", ariaLabel: `Live's tempo${host === null ? "" : `, ${fmtBpm(host)}`}`, title: "The stems go to Live's tempo" },
          { value: "song", label: "SONG", ariaLabel: `The song's tempo${songBpm === null ? "" : `, ${fmtBpm(songBpm)}`}`, title: "SEND TO LIVE sets Live to the song's tempo" },
        ]}
        value={s.options.tempoTarget}
        onChange={(tempoTarget) => actions.setOptions({ tempoTarget })}
      />
      <span className="flex gap-1">
        <Button ariaLabel="Half tempo" title="The beats were found at double time: halve them" disabled={off} onClick={fix("halve")} className="h-7 w-7">
          ÷2
        </Button>
        <Button ariaLabel="Double tempo" title="The beats were found at half time: double them" disabled={off} onClick={fix("double")} className="h-7 w-7">
          ×2
        </Button>
      </span>
      <Stepper
        label="Beat 1"
        down={{ icon: <Left />, ariaLabel: "Downbeat one beat earlier", title: "Bar 1 starts one beat earlier", disabled: off, onClick: fix("downbeatEarlier") }}
        up={{ icon: <Right />, ariaLabel: "Downbeat one beat later", title: "Bar 1 starts one beat later", disabled: off, onClick: fix("downbeatLater") }}
      >
        <span className={CONTROL} style={{ color: off ? "var(--dfx-disabled)" : "var(--foreground)" }}>
          BEAT 1
        </span>
      </Stepper>
    </Half>
  );
}

function KeyHalf() {
  const s = useAppState();
  const { actions } = useApp();
  const [open, setOpen] = useState<"song" | "pick" | null>(null);
  const songKey = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const song = songOf(s);
  const k = song?.analysis.key ?? null;
  const plan = keyPlanOf(s, song);
  const live = bridgeConnected(s) ? liveKey(liveOf(s)) : null;
  const { keyTarget, manualKey, shift } = s.options;
  const now = plan?.shift ?? 0;
  /** What is lit is what plays: none while the shift is set by hand. */
  const lit: KeyTarget | null = !plan ? keyTarget : plan.overridden ? null : plan.from === "live" ? "live" : plan.from === "manual" ? "pick" : "original";
  const low = !!k && !k.override && k.confidence === "low";
  const setShift = (n: number) => actions.setOptions({ shift: Math.max(SHIFT_MIN, Math.min(SHIFT_MAX, n)) });
  const pick = (t: KeyTarget) => {
    if (t !== "pick") return actions.setOptions({ keyTarget: t, shift: null });
    if (manualKey) actions.setOptions({ keyTarget: "pick", shift: null });
    setOpen("pick");
  };
  const about = k ? (k.override ? "set by you" : `confidence ${CONFIDENCE[k.confidence].toLowerCase()} ${fmtStrength(k.strength)}`) : "";

  return (
    <Half
      name="KEY"
      columns="104px 32px 92px"
      fact={
        <>
          {plan && k && (
            <span className={FACT} title="Camelot codes: the song's, and the one it plays in">
              {camelot(k.key)} → {camelot(plan.result)}
            </span>
          )}
          {low && (
            <button type="button" data-low-key title="The engine is not sure of the key: check it" onClick={() => setOpen("song")} className="st-press st-focus rounded-[var(--stp-radius-sm)] px-1.5 font-mono text-[11px] leading-4 font-semibold whitespace-nowrap" style={{ background: "var(--st-bad-chip)", color: "var(--st-bad-ink)" }}>
              LOW {fmtStrength(k.strength)}
            </button>
          )}
        </>
      }
      from={
        <button
          ref={songKey}
          type="button"
          disabled={!k}
          aria-haspopup="dialog"
          aria-expanded={open === "song"}
          aria-label={k ? `Song key ${keyLabel(k.key)}, ${about}: details and change` : "Song key"}
          title={k ? `The song's key, ${about}: what each stem says, and the key set by hand` : undefined}
          onClick={() => setOpen((o) => (o === "song" ? null : "song"))}
          className="st-press st-focus -ml-1.5 flex h-7 items-center gap-1 justify-self-start rounded-[var(--stp-radius-sm)] pr-1 pl-1.5"
        >
          <span className={VALUE}>{k ? keyLabel(k.key) : "—"}</span>
          {k && <span className="text-[var(--st-label)]"><Chevron /></span>}
        </button>
      }
      to={
        <span className={VALUE} aria-label={plan ? `Plays in ${keyLabel(plan.result)}` : undefined} style={{ color: plan ? "var(--st-ok)" : "var(--dfx-disabled)" }}>
          {plan ? keyLabel(plan.result) : "—"}
        </span>
      }
    >
      <div ref={controls}>
        <Segmented<KeyTarget>
          ariaLabel="Key target"
          options={[
            { value: "live", label: "LIVE", ariaLabel: live ? `Live's key, ${keyLabel(live)}` : "Live's key", title: live ? `Play in Live's Scale, ${keyLabel(live)}` : bridgeConnected(s) ? "Live's Scale is off: turn it on in Live, or pick a key" : "Live's key comes with the bridge", disabled: !live },
            {
              value: "pick",
              label: (
                <>
                  PICK
                  <Chevron />
                </>
              ),
              ariaLabel: manualKey ? `Your key, ${keyLabel(manualKey)}: change` : "Pick the key to play in",
              title: manualKey ? `Play in the key you picked, ${keyLabel(manualKey)}` : "Pick the key to play in",
            },
            { value: "original", label: "SONG", ariaLabel: "The song's own key", title: "Keep the song's own key" },
          ]}
          value={lit}
          onChange={pick}
        />
      </div>
      <Stepper
        label="Shift"
        down={{ icon: <Minus />, ariaLabel: "One semitone down", disabled: !song || now <= SHIFT_MIN, onClick: () => setShift(now - 1) }}
        up={{ icon: <Plus />, ariaLabel: "One semitone up", disabled: !song || now >= SHIFT_MAX, onClick: () => setShift(now + 1) }}
      >
        <button
          type="button"
          disabled={!song || shift === null}
          onClick={() => actions.setOptions({ shift: null })}
          aria-label={plan ? `Shift ${shiftLabel(now)}${plan.overridden ? ", set by hand: back to the key match" : ", the key match"}` : "Shift"}
          title={plan?.overridden ? `Set by hand; the key match moves ${shiftLabel(plan.auto)}. Click to go back to it.` : "How far the stems move to reach the key"}
          className="st-press st-focus h-7 w-[46px] rounded-[var(--stp-radius-sm)] font-mono text-[13px] font-semibold whitespace-nowrap"
          style={{ color: !song ? "var(--dfx-disabled)" : plan?.overridden ? "var(--st-ok)" : "var(--foreground)" }}
        >
          {plan ? shiftLabel(now) : "—"}
        </button>
      </Stepper>
      {open === "song" && k && <SongKeyPicker anchor={songKey} k={k} onClose={() => setOpen(null)} />}
      {open === "pick" && <KeyPicker anchor={controls} title="Play in" heading="TARGET KEY" value={keyTarget === "pick" ? manualKey : null} now={plan?.result ?? null} onClose={() => setOpen(null)} onPick={(key) => actions.setOptions({ keyTarget: "pick", manualKey: key, shift: null })} />}
    </Half>
  );
}

/** The song's key: what the engine found and how it knows, over the 24 keys to set another by ear. */
function SongKeyPicker({ anchor, k, onClose }: { anchor: React.RefObject<HTMLButtonElement | null>; k: KeyResult; onClose: () => void }) {
  const { actions } = useApp();
  const agree = k.votes.filter((v) => sameKey(v.key, k.detected)).length;
  const mono = "font-mono text-[11px] text-[var(--st-label)]";
  return (
    <KeyPicker
      anchor={anchor}
      title="Set the song's key"
      heading="SONG KEY"
      value={k.key}
      onClose={onClose}
      onPick={(key: Key) => void actions.fixKey(sameKey(key, k.detected) ? null : key)}
      header={
        <div className="flex flex-col gap-1.5 text-[12px] text-[var(--st-soft)]">
          <span className="flex items-baseline justify-between gap-3">
            <span>
              Found <span className="font-semibold text-[var(--foreground)]">{keyLabel(k.detected)}</span>
              {k.alternative && (
                <>
                  , maybe <span className="font-semibold text-[var(--foreground)]">{keyLabel(k.alternative.key)}</span>
                </>
              )}
            </span>
            <span className={mono}>
              {CONFIDENCE[k.confidence]} {fmtStrength(k.strength)}
            </span>
          </span>
          <span className={`flex flex-wrap gap-x-3 gap-y-0.5 ${mono}`} title={`${agree} of ${k.votes.length} stems agree`}>
            {k.votes.map((v) => (
              <span key={v.stem} style={{ color: sameKey(v.key, k.detected) ? "var(--st-soft)" : "var(--st-bad-ink)" }}>
                {stemWord(v.stem)} {keyLabel(v.key)}
              </span>
            ))}
          </span>
        </div>
      }
      footer={
        <Button disabled={!k.override} onClick={() => void actions.fixKey(null)} ariaLabel={`Use the key the engine found, ${keyLabel(k.detected)}`} className="h-7 self-end px-2">
          USE FOUND
        </Button>
      }
    />
  );
}
