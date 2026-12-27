import type { SendRequest, SendResult } from "@shared/engine-api";
import { useEffect } from "react";
import { BEATS_PER_BAR } from "../domain/grid";
import { sentence } from "../domain/format";
import { barsLabel } from "../domain/loop";
import { dragSource } from "../state/derive";
import { lockStatus } from "../state/lock-status";
import { useApp, useAppState } from "../state/use-app";
import { Button } from "./controls/controls";
import { Close } from "./icons";
import { NAME } from "./row";

/** A success says what landed in Live and goes after this long; an error stays until closed. */
const SENT_MS = 8000;

/** "bar 2", or "bar 2.3" off a bar line: where a Live beat is. */
const liveAt = (beat: number): string => {
  const bar = Math.floor(beat / BEATS_PER_BAR) + 1;
  const inBar = beat - (bar - 1) * BEATS_PER_BAR;
  return Math.abs(inBar) < 1e-6 ? `bar ${bar}` : `bar ${bar}.${Math.floor(inBar + 1e-6) + 1}`;
};
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "5 tracks, 5 clips · song bar 1 at Live bar 2": SendResult.startBeat is where the song's bar 1
 * lands (the clips start earlier, with the pickup bars), so that is the bar the line names. With a
 * pickup in front of BAR 1, "… at Live bar 2, after its pickup". With a range, "4 tracks, 4 clips · bars 33–48 at Live bar 2": there it is where the range's first beat landed.
 */
export function resultLine(r: SendResult, request: Pick<SendRequest, "target" | "range" | "start">): string {
  const what = request.range ? `bars ${barsLabel(request.range)}` : "song bar 1";
  const where = request.target === "session" ? (request.range ? ` · ${what} in a new scene` : " in a new scene") : ` · ${what} at Live ${liveAt(r.startBeat)}`;
  const pickup = request.target === "arrangement" && request.start === "bar1" && !request.range && r.startBeat > 0 ? ", after its pickup" : "";
  const parts = [`${count(r.tracks, "track")}, ${count(r.clips, "clip")}${where}${pickup}`];
  if (r.locators) parts.push(count(r.locators, "locator"));
  if (r.unwarped) parts.push(`${r.unwarped} not warped`);
  return parts.join(" · ");
}

type Note = { word: string; bad: boolean; text: string; fix?: string | null; close?: { label: string; run: () => void } };

/**
 * What just happened, over the foot of the last lane's wave: what a send made in Live, or what failed
 * and its fix. It floats there, so no lane moves and no control is ever under it.
 */
export function Notices() {
  const s = useAppState();
  const { actions } = useApp();
  const { send, fixing } = s;
  const { dismissSend, dismissFix } = actions;
  useEffect(() => {
    if (send.status !== "sent") return;
    const t = setTimeout(dismissSend, SENT_MS);
    return () => clearTimeout(t);
  }, [send, dismissSend]);

  const lock = lockStatus(s);
  const notes: Note[] = [];
  const src = dragSource(s);
  if (src.status === "failed") notes.push({ word: "LOOP NOT CUT", bad: true, text: src.error.message, fix: src.error.fix });
  if (s.render.status === "failed") notes.push({ word: "NOT RENDERED", bad: true, text: s.render.error.message, fix: s.render.error.fix });
  else if (lock.error) notes.push({ word: "NOT LOADED", bad: true, text: lock.error });
  if (fixing.error) notes.push({ word: "NOT CHANGED", bad: true, text: fixing.error.message, fix: fixing.error.fix, close: { label: "Close the message", run: dismissFix } });
  if (send.status === "sent") notes.push({ word: "SENT", bad: false, text: resultLine(send.result, send.request), close: { label: "Close the send message", run: dismissSend } });
  if (send.status === "failed") notes.push({ word: "NOT SENT", bad: true, text: send.error.message, fix: send.error.fix, close: { label: "Close the send message", run: dismissSend } });

  return (
    <div role="status" aria-live="polite" className="absolute right-0 bottom-0 left-[208px] z-10 flex flex-col">
      {notes.map((n) => (
        <div key={n.word} data-notice={n.bad ? "bad" : "ok"} className="flex min-h-7 items-center gap-3 border-t border-black py-1 pr-1.5 pl-3" style={{ background: n.bad ? "var(--st-bad-chip)" : "#10302c" }}>
          <span className={NAME} style={{ color: n.bad ? "var(--st-bad)" : "var(--st-ok)" }}>
            {n.word}
          </span>
          <span className="min-w-0 flex-1 text-[12px] leading-[1.35] text-[#ffffff]">
            {n.fix ? sentence(n.text) : n.text}
            {n.fix && <span className="text-[var(--st-soft)]"> {n.fix}</span>}
          </span>
          {n.close && (
            <Button look="plain" ariaLabel={n.close.label} onClick={n.close.run} className="-my-1 h-6 w-6">
              <Close />
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}
