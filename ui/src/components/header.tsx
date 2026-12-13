import type { Layout } from "@shared/contract";
import type { Quality } from "@shared/engine-api";
import product from "@shared/product.json";
import { useRef, useState } from "react";
import { fmtBpm, fmtPosition } from "../domain/format";
import { camelot, keyLabel } from "../domain/keys";
import { liveKey } from "../domain/lock";
import { bridgeOf, liveOf } from "../state/derive";
import { valueOf, type State } from "../state/model";
import { useApp, useAppState, useTransport } from "../state/use-app";
import { Button, ChipButton, Segmented } from "./controls/controls";
import { Chevron, Mark } from "./icons";
import { Popover } from "./overlay/popover";
import { useListbox } from "./overlay/use-listbox";

export const PRODUCT_NAME: string = product.name;

const LAYOUT_OPTIONS = [
  { value: 4 as Layout, label: "4 STEMS", title: "New songs split into vocals, drums, bass and other" },
  { value: 6 as Layout, label: "6 STEMS", title: "New songs split into vocals, drums, bass, piano, guitar and other" },
];

const MODELS: Record<Quality, { label: string; model: string; about: string }> = {
  fast: { label: "FAST", model: "Demucs", about: "htdemucs: about 20 s a song" },
  best: { label: "BEST", model: "RoFormer", about: "BS-RoFormer vocals, htdemucs_ft for the rest" },
};

export function Header() {
  const s = useAppState();
  const { actions, build } = useApp();
  const settings = valueOf(s.settings);
  return (
    <header
      className="flex h-[57px] flex-none items-center gap-3 px-3"
      style={{ backgroundImage: "var(--dfx-header-grad)", borderBottom: "1px solid #000", boxShadow: "0 1px 0 rgba(255,255,255,.04)" }}
    >
      <div className="mr-1.5 flex items-center gap-2.5" title={`${PRODUCT_NAME} ${s.plugin?.build || build || `${__ST_VERSION__} (browser)`}`}>
        <Mark size={28} />
        <h1 className="m-0 text-[15px] font-bold tracking-[0.08em]">{PRODUCT_NAME.toUpperCase()}</h1>
      </div>
      <Segmented<Layout>
        ariaLabel="Stems for new songs"
        options={LAYOUT_OPTIONS}
        value={settings?.layout ?? 4}
        onChange={(layout) => void actions.setLayout(layout)}
        disabled={!settings}
        height={28}
        fontSize={12}
        padX={12}
        tracking="0.06em"
        sunken
      />
      <ModelMenu quality={settings?.quality ?? "best"} disabled={!settings} onPick={(q) => void actions.setQuality(q)} />
      <div className="flex-1" />
      {/* One sunken display for everything about Live: the bridge on the left, Live's transport on the right. */}
      <div className="flex h-9 shrink-0 items-stretch rounded-[var(--stp-radius-sm)]" style={{ background: "var(--display)", boxShadow: "var(--stp-relief-down)" }}>
        <BridgeStatus state={s} onCheck={actions.checkBridge} />
        <span aria-hidden="true" className="my-2 w-px" style={{ background: "var(--border)" }} />
        <LiveReadout state={s} />
      </div>
    </header>
  );
}

function ModelMenu({ quality, disabled, onPick }: { quality: Quality; disabled: boolean; onPick: (q: Quality) => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const m = MODELS[quality];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Separation model for new songs: ${m.label}, ${m.model}`}
        title={`Separation model for new songs. ${m.about}`}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="flex h-8 shrink-0 cursor-pointer items-center gap-2.5 rounded-[var(--stp-radius-sm)] px-3 outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed"
        style={{ background: "var(--display)", boxShadow: open ? "inset 0 0 0 1px var(--border-accent), var(--stp-relief-down)" : "var(--stp-relief-down)", color: disabled ? "var(--dfx-disabled)" : "var(--foreground)" }}
      >
        <span className="font-mono text-[10px] font-medium tracking-[0.16em] text-[var(--st-label)]">MODEL</span>
        <span className="text-[14px] font-semibold">{m.label}</span>
        <span className="font-mono text-[11px] text-[var(--st-label)]">{m.model}</span>
        <Chevron className={open ? "rotate-180" : ""} />
      </button>
      {open && (
        <ModelList
          anchor={trigger}
          value={quality}
          onPick={(q) => {
            onPick(q);
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ModelList({ anchor, value, onPick, onClose }: { anchor: React.RefObject<HTMLButtonElement | null>; value: Quality; onPick: (q: Quality) => void; onClose: () => void }) {
  const order: Quality[] = ["fast", "best"];
  const list = useListbox({ layout: { columns: [order.length] }, labels: order.map((q) => MODELS[q].label), initialIndex: order.indexOf(value) });
  return (
    <Popover anchorRef={anchor} onClose={onClose} role="listbox" ariaLabel="Separation model" matchWidth className="py-1">
      <div onKeyDown={list.onKeyDown}>
        {order.map((q, i) => (
          <button
            key={q}
            type="button"
            {...list.optionProps(i)}
            aria-selected={q === value}
            onClick={() => onPick(q)}
            className="flex w-full cursor-pointer flex-col items-start gap-0.5 px-3 py-1.5 text-left outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]"
          >
            <span className={`flex items-baseline gap-2 text-[13px] font-semibold ${q === value ? "text-[var(--accent)]" : "text-[var(--foreground)]"}`}>
              {MODELS[q].label}
              <span className="font-mono text-[11px] font-normal text-[var(--st-label)]">{MODELS[q].model}</span>
            </span>
            <span className="text-[11px] text-[var(--st-label)]">{MODELS[q].about}</span>
          </button>
        ))}
      </div>
    </Popover>
  );
}

type BridgeLook = { dot: string; label: string; title: string; fix: string | null };

/** What the bridge status says: the engine first (starting, off), then the bridge's own status. */
export function bridgeLook(s: State): BridgeLook {
  if (s.plugin?.engineStarting) return { dot: "var(--st-label)", label: "STARTING ENGINE", title: "The plugin is starting stemista-engine", fix: null };
  const health = valueOf(s.health);
  if (!health) {
    if (s.health.status === "failed") return { dot: "var(--st-bad)", label: "ENGINE OFF", title: s.health.error.message, fix: s.health.error.fix };
    return { dot: "var(--st-led-off)", label: "CHECKING", title: "Asking the engine about Live", fix: null };
  }
  const b = health.bridge;
  switch (b.status) {
    case "connected":
      return { dot: "var(--st-ok)", label: `LIVE ${b.live ?? ""} · BRIDGE`.replace("  ", " "), title: `StemistaBridge ${b.version ?? ""} answers in Live ${b.live ?? ""}`, fix: null };
    case "missing":
      return { dot: "var(--st-bad)", label: "BRIDGE MISSING", title: "StemistaBridge is installed but does not answer: Live is closed, or it is not a Control Surface", fix: b.fix };
    case "notInstalled":
      return { dot: "var(--st-bad)", label: "NO BRIDGE", title: "StemistaBridge is not in any User Library's Remote Scripts", fix: b.fix };
    case "incompatible":
      return { dot: "var(--st-bad)", label: "OLD BRIDGE", title: `StemistaBridge ${b.version ?? "?"} is older than this engine needs`, fix: b.fix };
  }
}

function BridgeStatus({ state, onCheck }: { state: State; onCheck: () => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const look = bridgeLook(state);
  const bridge = bridgeOf(state);
  return (
    <>
      <Button
        ref={trigger}
        ariaLabel={`Bridge: ${look.label}`}
        title={look.title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        look="plain"
        className="h-full gap-2 rounded-r-none px-3 font-mono text-[11px] font-semibold tracking-[0.07em]"
      >
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: look.dot, animation: state.plugin?.engineStarting ? "st-pulse 1.2s ease-in-out infinite" : undefined }} />
        {look.label}
      </Button>
      {open && (
        <Popover anchorRef={trigger} onClose={() => setOpen(false)} role="dialog" ariaLabel="Bridge to Live" align="end" className="w-[300px] p-3">
          <div className="flex flex-col gap-2">
            <span className="font-mono text-[11px] font-semibold tracking-[0.16em]">{look.label}</span>
            <p className="m-0 text-[12px] leading-[1.45] text-[var(--st-soft)]">{look.title}.</p>
            {look.fix && <p className="m-0 text-[12px] leading-[1.45] text-[var(--foreground)]">{look.fix}</p>}
            {bridge && (
              <span className="font-mono text-[11px] text-[var(--st-dim)]">
                BRIDGE {bridge.version ?? "—"} · LIVE {bridge.live ?? "—"}
              </span>
            )}
            <div className="flex justify-end">
              <ChipButton onClick={onCheck} ariaLabel="Ask the engine about the bridge again">
                CHECK AGAIN
              </ChipButton>
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

/** Live's tempo, key and position, as the plugin and the bridge read them. */
function LiveReadout({ state }: { state: State }) {
  const bpm = useTransport((t) => (t ? fmtBpm(t.bpm) : "—"));
  const position = useTransport((t) => (t ? fmtPosition(t.ppq, t.sig) : "—"));
  const playing = useTransport((t) => !!t?.playing);
  const own = useTransport((t) => t?.source === "internal");
  const key = liveKey(liveOf(state));
  return (
    <div
      role="group"
      aria-label="Live"
      className="flex shrink-0 items-center gap-3.5 px-3.5 font-mono"
    >
      <span
        aria-label={playing ? (own ? "The plugin's own clock is playing" : "Live is playing") : own ? "The plugin's own clock is stopped" : "Live is stopped"}
        role="img"
        className="h-[7px] w-[7px] rounded-full"
        style={{ background: playing ? "var(--accent)" : "var(--st-led-off)" }}
      />
      <span className="whitespace-nowrap">
        <span className="text-[15px] font-semibold tabular-nums">{bpm}</span> <span className="text-[10px] tracking-[0.16em] text-[var(--st-label)]">BPM</span>
      </span>
      <span className="whitespace-nowrap" title={key ? "Live's Scale" : "Live's Scale is off, or the bridge does not answer"}>
        <span className="text-[15px] font-semibold">{key ? keyLabel(key) : "—"}</span>{" "}
        <span className="text-[10px] tracking-[0.12em] text-[var(--st-label)]">{key ? camelot(key) : "KEY"}</span>
      </span>
      <span className="min-w-[47px] text-[13px] tabular-nums text-[var(--st-soft)]">{position}</span>
      <span className="text-[10px] tracking-[0.16em] text-[var(--st-label)]" title={own ? "Live is stopped: the stems play on the plugin's own clock" : "Live's transport"}>
        {own ? "CLOCK" : "LIVE"}
      </span>
    </div>
  );
}
