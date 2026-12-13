import { createJucePlugin, type JuceGlobal } from "./juce";
import type { Plugin } from "./types";

export type HostWindow = {
  __JUCE__?: JuceGlobal;
  location?: { search: string };
};

/**
 * Inside the plugin `window.__JUCE__.backend` exists and the UI talks to C++. Anywhere else (a
 * browser, the screenshot harness) it falls back to the mock plugin, which plays the engine too,
 * loaded as its own chunk so the plugin never parses it.
 */
export async function connectPlugin(win: HostWindow): Promise<Plugin> {
  const juce = win.__JUCE__;
  if (juce?.backend) return createJucePlugin({ ...juce, backend: juce.backend });
  const { createMockPlugin, mockOptionsFromSearch } = await import("./mock");
  return createMockPlugin(mockOptionsFromSearch(win.location?.search ?? ""));
}
