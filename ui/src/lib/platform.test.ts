import { describe, expect, it } from "vitest";
import { defaultStemsFolder, detectPlatform, fileManager } from "./platform";

const EDGE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const WKWEBVIEW = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

describe("platform", () => {
  it("reads Windows from WebView2's user agent and macOS from WKWebView's", () => {
    expect(detectPlatform(EDGE)).toBe("windows");
    expect(detectPlatform(WKWEBVIEW)).toBe("mac");
  });

  it("lets the mock stand in for either", () => {
    expect(detectPlatform(WKWEBVIEW, "?scene=ready&platform=windows")).toBe("windows");
    expect(detectPlatform(EDGE, "?platform=mac")).toBe("mac");
    expect(detectPlatform(EDGE, "?platform=linux")).toBe("windows");
  });

  it("names each system's file manager and stems folder", () => {
    expect(fileManager("mac")).toBe("Finder");
    expect(fileManager("windows")).toBe("File Explorer");
    expect(defaultStemsFolder("mac")).toBe("~/Music/Stemista");
    expect(defaultStemsFolder("windows")).toBe("~\\Music\\Stemista");
  });
});
