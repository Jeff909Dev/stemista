/** The system the page runs on. WebView2 on Windows says "Windows NT" in its user agent; WKWebView on macOS
 *  says "Macintosh". The mock's `?platform=windows` stands in for Windows in a browser and in the shots. */
export type Platform = "mac" | "windows";

export function detectPlatform(userAgent: string, search = ""): Platform {
  const forced = new URLSearchParams(search).get("platform");
  if (forced === "windows" || forced === "mac") return forced;
  return /Windows/i.test(userAgent) ? "windows" : "mac";
}

export const platform: Platform =
  typeof navigator === "undefined" ? "mac" : detectPlatform(navigator.userAgent, typeof location === "undefined" ? "" : location.search);

/** The file manager REVEAL opens. */
export const fileManager = (p: Platform = platform): string => (p === "windows" ? "File Explorer" : "Finder");

/** Where new songs go until the engine says otherwise, as the folder line shows it. */
export const defaultStemsFolder = (p: Platform = platform): string => (p === "windows" ? "~\\Music\\Stemista" : "~/Music/Stemista");
