import type { Layout } from "@shared/contract";
import type { Quality } from "@shared/engine-api";
import product from "@shared/product.json";
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { fmtBpm, fmtPosition, sentence } from "../domain/format";
import { keyLabel } from "../domain/keys";
import { liveKey } from "../domain/lock";
import { foldPaste } from "../domain/queue";
import { hostBpmOf, liveOf, songOf } from "../state/derive";
import { valueOf } from "../state/model";
import { useApp, useAppState, useTransport } from "../state/use-app";
import { BridgePopover, bridgeLook } from "./bridge";
import { Button, CONTROL, Segmented } from "./controls/controls";
import { Mark, Plus } from "./icons";

export const PRODUCT_NAME: string = product.name;

const LAYOUTS = [
  { value: 4 as Layout, label: "4 STEMS", title: "The next links split into vocals, drums, bass and other" },
  { value: 6 as Layout, label: "6 STEMS", title: "The next links split into vocals, drums, bass, piano, guitar and other" },
];

const QUALITIES = [
  { value: "fast" as Quality, label: "FAST", title: "The next links split with Demucs: about 20 s a song" },
  { value: "best" as Quality, label: "BEST", title: "The next links split with BS-RoFormer: slower, cleaner stems" },
];

/** Where a song comes in and how it will be split, together; and, over the way out, whether Live is there. */
export function Header() {
  const s = useAppState();
  const { actions, build } = useApp();
  const settings = valueOf(s.settings);
  return (
    <header data-row className="relative flex h-12 flex-none items-center border-b border-black px-3" style={{ background: "var(--header)" }}>
      <div className="flex w-[208px] items-center gap-2.5" title={`${PRODUCT_NAME} ${s.plugin?.build || build || `${__ST_VERSION__} (browser)`}`}>
        <Mark />
        <h1 className="m-0 text-[15px] font-bold tracking-[0.08em]">{PRODUCT_NAME.toUpperCase()}</h1>
      </div>
      <div className="flex items-center gap-2">
        <LinksField />
        <Segmented<Layout> ariaLabel="Stems for new songs" options={LAYOUTS} value={settings?.layout ?? 4} onChange={(layout) => void actions.setLayout(layout)} disabled={!settings} />
        <Segmented<Quality> ariaLabel="Quality for new songs" options={QUALITIES} value={settings?.quality ?? "best"} onChange={(q) => void actions.setQuality(q)} disabled={!settings} />
      </div>
      <LinksNote />
      <LiveDisplay />
    </header>
  );
}

/** One or many links, separated by spaces or new lines: a list pasted from elsewhere keeps its links apart. */
function LinksField() {
  const s = useAppState();
  const { actions } = useApp();
  const { links } = s;
  const [text, setText] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const empty = !text.trim();
  /** The next step while there is no song to send, or once there is a link to add; never with the engine off, which takes no links. */
  const next = !links.adding && s.health.status !== "failed" && (!songOf(s) || !empty);

  /** With nothing typed, + puts the cursor in the field. */
  const submit = async () => {
    if (empty) return field.current?.focus();
    if (await actions.addLinks(text)) setText("");
  };

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (!/\s/.test(pasted.trim())) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const insert = `${before && !before.endsWith(" ") ? " " : ""}${foldPaste(pasted)} `;
    setText(before + insert + text.slice(end).trimStart());
    actions.clearLinksNote();
    requestAnimationFrame(() => el.setSelectionRange(before.length + insert.length, before.length + insert.length));
  };

  return (
    <div
      className="flex h-7 w-[440px] items-center rounded-[var(--stp-radius-sm)] pr-0.5 pl-2.5 focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-solid focus-within:outline-[var(--accent)]"
      style={{ background: "var(--display)", boxShadow: `inset 0 0 0 1px ${links.error ? "var(--st-bad)" : "rgba(255,255,255,0.1)"}` }}
    >
      <input
        ref={field}
        id="yt-links"
        type="text"
        value={text}
        autoComplete="off"
        spellCheck={false}
        aria-label="LINKS"
        aria-describedby={links.error ? "links-note" : undefined}
        aria-invalid={links.error ? true : undefined}
        placeholder="Paste YouTube links"
        title="One or many YouTube links, separated by spaces or new lines; Enter adds them"
        onChange={(e) => {
          setText(e.target.value);
          if (links.error || links.leftOut) actions.clearLinksNote();
        }}
        onPaste={onPaste}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
        className="h-full min-w-0 flex-1 border-0 bg-transparent text-[13px] font-medium text-[var(--foreground)] outline-none select-text"
      />
      <Button
        look="plain"
        onClick={() => void submit()}
        disabled={links.adding}
        ariaLabel="Add the links"
        title="Add the links (Enter)"
        className="h-6 w-6"
        style={next ? { backgroundImage: "var(--stp-amber-grad)", color: "#1a0f00" } : undefined}
      >
        <Plus size={14} />
      </Button>
    </div>
  );
}

/** Long enough to be read on coming back from the browser the link was copied in. */
const LEFT_OUT_MS = 20000;

/** Why the last links were not added, or how much of a long playlist was not: in the header's own free space, so nothing moves for it. */
function LinksNote() {
  const { links } = useAppState();
  const { clearLinksNote } = useApp().actions;
  const { error, leftOut } = links;
  useEffect(() => {
    if (!leftOut) return;
    const t = setTimeout(clearLinksNote, LEFT_OUT_MS);
    return () => clearTimeout(t);
  }, [leftOut, clearLinksNote]);
  if (!error && !leftOut) return null;
  const text = !error ? `Only the playlist's first 50 songs were added: ${leftOut} stay out.` : error.fix ? `${sentence(error.message)} ${error.fix}` : error.message;
  return (
    <span id="links-note" role={error ? "alert" : "status"} title={text} className={`absolute left-[924px] line-clamp-3 w-[196px] text-[11px] leading-[1.25] ${error ? "text-[var(--st-bad-ink)]" : "text-[var(--st-soft)]"}`}>
      {text}
    </span>
  );
}

/** Live: there, and where its playhead is; or what stands in the way, a click from its fix. */
function LiveDisplay() {
  const s = useAppState();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const look = bridgeLook(s);
  const connected = look.label === "LIVE";
  const position = useTransport((t) => (t ? fmtPosition(t.ppq, t.sig) : "—"));
  const playing = useTransport((t) => !!t?.playing);
  const own = useTransport((t) => t?.source === "internal");
  const key = liveKey(liveOf(s));
  const bpm = hostBpmOf(s);
  const facts = [bpm === null ? null : `${fmtBpm(bpm)} BPM`, key ? keyLabel(key) : "its Scale is off", own ? "stopped: the stems play on the plug-in's own clock" : playing ? "playing" : "stopped"];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Bridge: ${look.label}`}
        title={connected ? `${look.title}: ${facts.filter(Boolean).join(", ")}` : look.title}
        onClick={() => setOpen((o) => !o)}
        className={`st-press st-focus absolute right-3 flex h-7 w-[136px] items-center gap-1.5 rounded-[var(--stp-radius-sm)] px-2 ${CONTROL}`}
        style={{ background: "var(--display)", color: look.trouble ? "var(--st-bad-ink)" : "var(--foreground)" }}
      >
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: look.dot, animation: s.plugin?.engineStarting ? "st-pulse 1.2s ease-in-out infinite" : undefined }} />
        {connected && own ? "CLOCK" : look.label}
        {connected && (
          <span data-live-position className="ml-auto text-[13px] tracking-normal tabular-nums" style={{ color: playing ? "#ffffff" : "var(--st-label)" }}>
            {position}
          </span>
        )}
      </button>
      {open && <BridgePopover anchor={trigger} onClose={() => setOpen(false)} />}
    </>
  );
}
