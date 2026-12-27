import type { Command, CommandResult, PluginState, TransportTick } from "@shared/contract";

/** The two C++ -> JS events, keyed by the name the UI uses. */
export type PluginEventMap = {
  state: PluginState;
  transport: TransportTick;
};

export type PluginEventName = keyof PluginEventMap;

export type Unsubscribe = () => void;

/** Every command resolves, never rejects. A success carries what CommandData gives that command. */
export type Send = <C extends Command>(cmd: C) => Promise<CommandResult<C["type"]>>;

/**
 * The plugin's C++ side as the UI sees it. Two implementations: the JUCE backend inside the plugin
 * (`juce.ts`) and the in-browser mock (`mock/`), which plays the engine behind it too. The UI never
 * knows which one it has beyond `kind`.
 */
/** Where the mouse is over the page, in CSS px, while the plugin window is not the key one; null: it left. */
export type HostHover = { x: number; y: number } | null;

export interface Plugin {
  readonly kind: "juce" | "mock";
  /** No host around it (the Standalone): there is no Live tempo to follow. */
  readonly hostless?: boolean;
  send: Send;
  on<E extends PluginEventName>(event: E, listener: (payload: PluginEventMap[E]) => void): Unsubscribe;
  /**
   * The plugin's st_hover (optional): WebKit gives a page in a window that is not the key one no mouse
   * moves, so no :hover and no title tooltips; the editor sends the mouse position instead.
   */
  onHover?(listener: (at: HostHover) => void): Unsubscribe;
  /** The plugin's st_strip (optional): the mouse came over the native drag strip, which is not in the page. */
  onStrip?(listener: () => void): Unsubscribe;
  /** Drops listeners and timers; the view calls it on unmount. */
  dispose(): void;
}
