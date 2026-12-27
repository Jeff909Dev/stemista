import type { RefObject } from "react";
import { sentence } from "../domain/format";
import { bridgeOf } from "../state/derive";
import { valueOf, type State } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { Button } from "./controls/controls";
import { Popover } from "./overlay/popover";

/** `trouble`: the label names what to do about it, and the popover how; null while Live answers. */
export type BridgeLook = { dot: string; label: string; title: string; fix: string | null; trouble: boolean };

/** What stands between the plug-in and Live: the engine first (starting, off), then the bridge's own status. */
export function bridgeLook(s: State): BridgeLook {
  if (s.plugin?.engineStarting) return { dot: "var(--st-label)", label: "STARTING…", title: "The plug-in is starting its engine", fix: null, trouble: false };
  const health = valueOf(s.health);
  if (!health) {
    if (s.health.status === "failed") return { dot: "var(--st-bad)", label: "ENGINE OFF", title: s.health.error.message, fix: s.health.error.fix, trouble: true };
    return { dot: "var(--st-led-off)", label: "CHECKING…", title: "Asking the engine about Live", fix: null, trouble: false };
  }
  const b = health.bridge;
  switch (b.status) {
    case "connected":
      return { dot: "var(--st-ok)", label: "LIVE", title: `Connected to Live ${b.live ?? ""}`.trim(), fix: null, trouble: false };
    case "missing":
      return { dot: "var(--st-bad)", label: "CONNECT BRIDGE", title: "StemistaBridge is installed but does not answer: Live is closed, or the bridge is not a Control Surface", fix: b.fix, trouble: true };
    case "notInstalled":
      return { dot: "var(--st-bad)", label: "INSTALL BRIDGE", title: "StemistaBridge is not in Live's Remote Scripts", fix: b.fix, trouble: true };
    case "incompatible":
      return { dot: "var(--st-bad)", label: "UPDATE BRIDGE", title: `StemistaBridge ${b.version ?? "?"} is older than this version needs`, fix: b.fix, trouble: true };
  }
}

/** What is wrong with the way to Live and how to put it right: from the header, and from SEND while it cannot go. */
export function BridgePopover({ anchor, onClose }: { anchor: RefObject<HTMLElement | null>; onClose: () => void }) {
  const s = useAppState();
  const { actions } = useApp();
  const look = bridgeLook(s);
  const bridge = bridgeOf(s);
  return (
    <Popover anchorRef={anchor} onClose={onClose} role="dialog" ariaLabel="Bridge to Live" align="end" className="w-[320px] p-3">
      <div className="flex flex-col gap-2 text-[12px] leading-[1.45]">
        <p className="m-0 text-[var(--st-soft)]">{sentence(look.title)}</p>
        {look.fix && <p className="m-0 text-[var(--foreground)]">{look.fix}</p>}
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-[11px] text-[var(--st-label)]">{bridge ? `BRIDGE ${bridge.version ?? "—"}  LIVE ${bridge.live ?? "—"}` : ""}</span>
          <Button onClick={actions.checkBridge} ariaLabel="Ask the engine about the bridge again" className="h-7 px-2">
            CHECK AGAIN
          </Button>
        </div>
      </div>
    </Popover>
  );
}
