import { useCallback, useEffect, type SyntheticEvent } from "react";
import type { HostWindow } from "./bridge/connect";
import { Header } from "./components/header";
import { HoverTip } from "./components/hover-tip";
import { LockRow } from "./components/lock-row";
import { SendRow } from "./components/send-row";
import { SongsRow } from "./components/songs-row";
import { Timeline } from "./components/timeline/timeline";
import { currentRender, songOf } from "./state/derive";
import { peaksKey, type State } from "./state/model";
import { AppContext, useApp, useAppConnection, useAppState, type App as AppHandle } from "./state/use-app";

const host = window as unknown as HostWindow;

export function App() {
  const app = useAppConnection(host);
  if (!app) return <div className="flex h-full items-center justify-center font-mono text-[11px] tracking-[0.14em] text-[var(--st-label)]">CONNECTING</div>;
  return <AppView app={app} />;
}

/** The ways out of the plug-in: near one, the loop is cut so its files are there before the press. Under the send row is the native drag strip. */
const WAYS_OUT = "footer, [data-lane-header]";

/** The screen on a running controller: the plugin's, the mock's, or a test's. */
export function AppView({ app }: { app: AppHandle }) {
  return (
    <AppContext.Provider value={app}>
      <Shell kind={app.kind} />
      <HoverTip />
    </AppContext.Provider>
  );
}

/**
 * The window, 1280 x 840, in the order a song goes through it: it comes in (the header), it is one of
 * the songs at hand, it sits in the set's tempo and key or not, you find its bars, and it goes to Live.
 * Every row is a lane (components/row.tsx): a name on the left, what it holds on the right, one seam
 * between them down the whole window.
 */
function Shell({ kind }: { kind: AppHandle["kind"] }) {
  useSpacePassthrough();
  const settled = isSettled(useAppState());
  const { actions, onHover, onStrip } = useApp();
  const reachAt = useCallback((el: EventTarget | null) => actions.reach(el instanceof Element && !!el.closest(WAYS_OUT)), [actions]);
  const reach = (e: SyntheticEvent) => reachAt(e.target);
  // What the page does not hear itself: the mouse while the window is not the key one, and over the native strip.
  useEffect(() => onHover?.((at) => at && reachAt(document.elementFromPoint(at.x, at.y))), [onHover, reachAt]);
  useEffect(() => onStrip?.(() => actions.reach(true)), [onStrip, actions]);
  return (
    // data-settled: the screenshot harness waits for every first answer before it shoots.
    <div data-plugin={kind} data-settled={settled} onPointerOver={reach} onFocus={reach} onPointerUp={actions.letGo} onPointerCancel={actions.letGo} className="relative flex h-full min-h-0 flex-col overflow-hidden bg-black font-sans text-[var(--foreground)]">
      <Header />
      <main className="flex min-h-0 flex-1 flex-col">
        <SongsRow />
        <LockRow />
        <Timeline />
      </main>
      <SendRow />
    </div>
  );
}

/** Every first answer is in: the engine's, the plugin's, and the song's render and peaks. */
function isSettled(s: State): boolean {
  if (!s.hydrated || s.health.status === "pending" || s.live.status === "pending" || s.jobs.status === "pending" || s.settings.status === "pending") return false;
  if (!s.songsLoaded) return s.health.status === "failed";
  const song = songOf(s);
  if (!song) return !s.options.songId;
  const rendered = s.render.status === "failed" || (s.render.status === "done" && !!currentRender(s));
  const render = currentRender(s);
  return rendered && song.stems.every((f) => !!s.peaks[peaksKey(song.id, f.stem, null)] && (!render || !!s.peaks[peaksKey(song.id, f.stem, render.id)]));
}

const isTextEntry = (el: Element | null) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable);

/**
 * Space belongs to Live's transport (Effectista's rule). A control focused by a click would otherwise
 * eat it, so Space drops that focus and lets the event through untouched; the page never binds it.
 * A control reached with the keyboard keeps Space, because the producer is operating the plugin on
 * purpose, and the LINKS field types it.
 */
function useSpacePassthrough() {
  useEffect(() => {
    let lastInput: "pointer" | "keyboard" = "pointer";
    const onPointerDown = () => {
      lastInput = "pointer";
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow")) {
        lastInput = "keyboard";
        return;
      }
      if (e.key !== " ") return;
      const el = document.activeElement;
      if (isTextEntry(el) || (lastInput === "keyboard" && el && el !== document.body)) return;
      if (el instanceof HTMLElement) el.blur();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
}
