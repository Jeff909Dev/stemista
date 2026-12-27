import type { TransportTick } from "@shared/contract";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { connectPlugin, type HostWindow } from "../bridge/connect";
import { initialBuild } from "../bridge/juce";
import type { Plugin } from "../bridge/types";
import { createController, type Controller, type Pace } from "./controller";
import type { State } from "./model";

/** `build`: the plugin's from its initialisation data, until st_state says it; `onHover`, `onStrip`: st_hover and st_strip, when the plugin sends them. */
export type App = Controller & { kind: Plugin["kind"]; build: string | null; onHover: Plugin["onHover"]; onStrip: Plugin["onStrip"] };

/** Starts a controller on `plugin` for the page's life. */
export function startApp(plugin: Plugin, pace?: Partial<Pace>, build: string | null = null): App {
  const controller = createController(plugin, pace);
  controller.start();
  return { ...controller, kind: plugin.kind, build, onHover: plugin.onHover?.bind(plugin), onStrip: plugin.onStrip?.bind(plugin) };
}

/**
 * Connects to the plugin (or the mock) and starts the controller. The plugin owns playback and the
 * engine owns the jobs: the UI only mirrors them and asks.
 */
export function useAppConnection(win: HostWindow): App | null {
  const [app, setApp] = useState<App | null>(null);
  useEffect(() => {
    let disposed = false;
    let started: App | null = null;
    void connectPlugin(win).then((plugin) => {
      if (disposed) return plugin.dispose();
      started = startApp(plugin, undefined, initialBuild(win.__JUCE__?.initialisationData));
      setApp(started);
    });
    return () => {
      disposed = true;
      started?.dispose();
    };
  }, [win]);
  return app;
}

export const AppContext = createContext<App | null>(null);

export function useApp(): App {
  const app = useContext(AppContext);
  if (!app) throw new Error("useApp outside <AppContext>");
  return app;
}

/** The whole state; the component redraws when any of it changes. */
export function useAppState(): State {
  const { store } = useApp();
  return useSyncExternalStore(store.subscribe, store.get);
}

/** One value of the 30 Hz transport: the component redraws only when it changes. */
export function useTransport<T>(pick: (t: TransportTick | null) => T): T {
  const { transport } = useApp();
  return useSyncExternalStore(transport.subscribe, () => pick(transport.get()));
}
