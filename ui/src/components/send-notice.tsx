import type { SendRequest, SendResult } from "@shared/engine-api";
import { useEffect } from "react";
import { BEATS_PER_BAR } from "../domain/grid";
import { barsLabel } from "../domain/loop";
import { useApp, useAppState } from "../state/use-app";
import { Button } from "./controls/controls";
import { Close } from "./icons";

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
 * range, "4 tracks, 4 clips · bars 33–48 at Live bar 2": there it is where the range's first beat landed.
 */
export function resultLine(r: SendResult, request: Pick<SendRequest, "target" | "range">): string {
  const what = request.range ? `bars ${barsLabel(request.range)}` : "song bar 1";
  const where = request.target === "session" ? (request.range ? ` · ${what} in a new scene` : " in a new scene") : ` · ${what} at Live ${liveAt(r.startBeat)}`;
  const parts = [`${count(r.tracks, "track")}, ${count(r.clips, "clip")}${where}`];
  if (r.locators) parts.push(count(r.locators, "locator"));
  if (r.unwarped) parts.push(`${r.unwarped} not warped`);
  return parts.join(" · ");
}

/**
 * What the last send did, under STEMS: what it made in Live, or why it failed and the fix. It takes
 * its own row (the lanes give up a little height while it shows), so it never covers a control.
 */
export function SendNotice() {
  const { send } = useAppState();
  const { actions } = useApp();
  const onClose = actions.dismissSend;
  useEffect(() => {
    if (send.status !== "sent") return;
    const t = setTimeout(onClose, SENT_MS);
    return () => clearTimeout(t);
  }, [send, onClose]);
  const shown = send.status === "sent" || send.status === "failed";
  const failed = send.status === "failed";
  return (
    <div role="status" aria-live="polite" className={shown ? "flex-none" : "contents"}>
      {shown && (
        <div
          className="flex items-start gap-3 rounded-[var(--stp-radius-lg)] border py-2 pr-2 pl-3"
          style={{ background: "var(--surface-2)", borderColor: failed ? "var(--st-bad)" : "var(--border)" }}
        >
          <span className="shrink-0 pt-px font-mono text-[11px] font-semibold tracking-[0.14em]" style={{ color: failed ? "var(--st-bad)" : "var(--st-ok)" }}>
            {failed ? "SEND FAILED" : "SENT TO LIVE"}
          </span>
          <span className="min-w-0 flex-1 text-[12px] leading-[1.35]">
            {send.status === "sent" && <span className="text-[var(--foreground)]">{resultLine(send.result, send.request)}.</span>}
            {send.status === "failed" && (
              <>
                <span className="text-[var(--foreground)]">{send.error.message}</span>
                {send.error.fix && <span className="text-[var(--st-soft)]"> {send.error.fix}</span>}
              </>
            )}
          </span>
          <Button look="plain" ariaLabel="Close the send message" onClick={onClose} className="-my-0.5 h-5 w-5">
            <Close />
          </Button>
        </div>
      )}
    </div>
  );
}
