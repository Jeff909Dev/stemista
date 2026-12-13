/**
 * The real Standalone, run the way e2e-plugin.mjs runs it (the family's standalone.mjs,
 * adapted): in a throwaway home (CFFIXED_USER_HOME and HOME) with no audio device, driven by steps
 * through the STEMISTA_STEPS hook (PluginEditor.cpp), never on the user's screen (watchScreen), with
 * the user's Stemista files hashed before and after (userFiles, changes).
 *
 * The hook keeps the app out of the user's way: activation policy accessory (no Dock icon, no menu bar,
 * never activated), its window transparent, click-through and out of Mission Control before it first
 * shows, every mouse event macOS hands it dropped. The app pictures its own web view, so nobody needs
 * to see it, and the real mouse is never moved. The screen watch kills the app the first time it
 * becomes the active app or shows a window the user could see.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const uiRoot = fileURLToPath(new URL("..", import.meta.url));
export const repo = join(uiRoot, "..");
export const APP = join(repo, "plugin/build/Stemista_artefacts/Release/Standalone/Stemista.app");
const BIN = join(APP, "Contents/MacOS/Stemista");

/** A port nothing listens on now: the kernel's pick, given back. */
export function freePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** ~/Library/Application Support/Stemista/engine.json under `home`: the plugin's launcher reads the port there, and starts `command` when nothing answers. */
export function writeEngineJson(home, port, command) {
  const dir = join(home, "Library/Application Support/Stemista");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "engine.json"), JSON.stringify({ python: command[0], args: command.slice(1), module: "stemista_engine", port }, null, 2));
}

/** Why the Standalone cannot run this ui/dist, or null when it can. */
export async function bundleProblem() {
  if (!existsSync(BIN)) return `no Standalone at ${APP}: run \`npm run plugin:full\` at the repo root first`;
  const shipped = await readFile(join(APP, "Contents/Resources/webapp/index.html")).catch(() => null);
  const built = await readFile(join(uiRoot, "dist/index.html")).catch(() => null);
  if (!shipped || !built || !shipped.equals(built)) return "the Standalone does not carry this ui/dist: run `npm run plugin:full` at the root";
  return null;
}

// --- The user's files, before and after ------------------------------------------------------------
const home = homedir();
const HASH_LIMIT = 64 * 1024 * 1024;
/** Hashed whole: Stemista's settings, its folder (engine.json, songs, models listed when huge) and what the app's WebKit keeps. */
const GUARDED = [
  "Library/Application Support/Stemista.settings",
  "Library/Application Support/Stemista",
  "Library/Preferences/com.stepista.stemista.plist",
  "Library/WebKit/com.stepista.stemista",
  "Library/HTTPStorages/com.stepista.stemista",
  "Library/Caches/com.stepista.stemista",
  "Library/Caches/Stemista",
  "Library/Saved Application State/com.stepista.stemista.savedState",
  "Library/Logs/Stemista",
];
/** Listed by size and modification time: the songs Stemista writes to Music. */
const LISTED = ["Music/Stemista"];

async function walk(path, visit) {
  const info = await stat(path).catch(() => null);
  if (!info) return;
  if (!info.isDirectory()) return visit(path, info);
  for (const entry of (await readdir(path)).sort()) await walk(join(path, entry), visit);
}

export async function userFiles() {
  const files = {};
  const listed = (info) => `${info.size} bytes, modified ${info.mtimeMs}`;
  for (const rel of GUARDED)
    await walk(join(home, rel), async (path, info) => {
      files[path] = info.size > HASH_LIMIT ? listed(info) : createHash("sha256").update(await readFile(path)).digest("hex");
    });
  for (const rel of LISTED)
    await walk(join(home, rel), (path, info) => {
      files[path] = listed(info);
    });
  return files;
}

export function changes(before, after) {
  const out = [];
  for (const [path, value] of Object.entries(before)) if (after[path] !== value) out.push(`${after[path] === undefined ? "removed" : "changed"}: ${path}`);
  for (const path of Object.keys(after)) if (!(path in before)) out.push(`added: ${path}`);
  return out;
}

// --- one run of the Standalone -----------------------------------------------------------------
/** The JUCE Standalone's settings with no audio device: it opens none. */
const NO_AUDIO_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>

<PROPERTIES>
  <VALUE name="audioSetup">
    <DEVICESETUP deviceType="CoreAudio" audioOutputDeviceName="" audioInputDeviceName=""/>
  </VALUE>
</PROPERTIES>
`;

/** The file the hook evaluates in the page: the kit, then the steps, then quit with the report. */
export const stepsSource = (kit, audit, steps, config) => `(() => {
  const t = (${kit.toString()})(${audit.toString()});
  (${steps.toString()})(t, ${JSON.stringify(config)}).then(() => t.quit(), (e) => t.fail(e));
})();
void 0;
`;

// --- The user's screen, during each run ------------------------------------------------------------
/** JXA, every 100 ms until killed: the frontmost app, and the windows of the app `pid` that the user
 * could see (on screen, not transparent, on a display), as a line of JSON each time they change. */
const SCREEN_WATCH = `ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run(argv) {
  const pid = Number(argv[0]);
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  const screens = ObjC.unwrap($.NSScreen.screens);
  const top = screens[0].frame.size.height;
  const displays = screens.map((s) => ({ x: s.frame.origin.x, y: top - s.frame.origin.y - s.frame.size.height, w: s.frame.size.width, h: s.frame.size.height }));
  const meets = (b) => displays.some((d) => b.X < d.x + d.w && b.X + b.Width > d.x && b.Y < d.y + d.h && b.Y + b.Height > d.y);
  let last = "";
  for (;;) {
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID))) || [];
    const seen = windows.filter((w) => w.kCGWindowOwnerPID === pid && w.kCGWindowAlpha > 0 && meets(w.kCGWindowBounds)).map((w) => w.kCGWindowBounds);
    const line = JSON.stringify({ front: front.processIdentifier, name: ObjC.unwrap(front.localizedName), seen });
    if (line !== last) out.writeData($(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
    last = line;
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  }
}`;

/** Watches the user's screen while `child` runs: it must never become the active app nor show them a
 * window. The first time it does, the run stops at once, so he gets his screen back. */
function watchScreen(child) {
  const watcher = spawn("osascript", ["-l", "JavaScript", "-e", SCREEN_WATCH, String(child.pid)], { stdio: ["ignore", "pipe", "ignore"] });
  const seen = { frontBefore: null, frontChanges: [], faults: [] };
  let buffered = "";
  watcher.stdout.on("data", (chunk) => {
    buffered += chunk;
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const sample = JSON.parse(buffered.slice(0, at));
      buffered = buffered.slice(at + 1);
      seen.frontBefore ??= sample.front === child.pid ? "Stemista" : sample.name;
      if (sample.name !== (seen.frontChanges.at(-1) ?? seen.frontBefore)) seen.frontChanges.push(sample.name);
      const faults = [
        ...(sample.front === child.pid ? ["Stemista became the active app"] : []),
        ...sample.seen.map((b) => `a Stemista window showed on the user's screen at ${b.X},${b.Y} ${b.Width}x${b.Height}`),
      ];
      if (faults.length && !seen.faults.length) child.kill("SIGKILL");
      seen.faults.push(...faults.filter((f) => !seen.faults.includes(f)));
    }
  });
  return { seen, stop: () => watcher.kill() };
}

/**
 * Runs the Standalone in `dir`/home until its steps quit it (or `timeoutMs`). `prepare(home)` sets
 * the home up first; `env` adds to the environment, which keeps none of the shell's STEMISTA_ hooks.
 * Returns the page's report, the app's log, its exit, what the user's screen saw and how long it took.
 */
export async function runStandalone(dir, { source, env = {}, prepare, timeoutMs = 300_000 }) {
  const runHome = join(dir, "home");
  await mkdir(runHome, { recursive: true });
  await prepare?.(runHome);
  await mkdir(join(runHome, "Library/Application Support"), { recursive: true });
  await writeFile(join(runHome, "Library/Application Support/Stemista.settings"), NO_AUDIO_SETTINGS);
  const stepsFile = join(dir, "steps.js");
  await writeFile(stepsFile, source);

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("STEMISTA_")));
  const child = spawn(BIN, [], {
    env: { ...inherited, HOME: runHome, CFFIXED_USER_HOME: runHome, STEMISTA_STEPS: stepsFile, ...env },
    stdio: "ignore",
  });
  const started = Date.now();
  const screen = watchScreen(child);
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const { code, signal } = await exited;
  clearTimeout(timer);
  screen.stop();
  const seconds = Math.round((Date.now() - started) / 100) / 10;

  const log = await readFile(join(runHome, "Library/Logs/Stemista/stemista.log"), "utf8").catch(() => "");
  const reportFile = join(dir, "report.json");
  const report = existsSync(reportFile)
    ? JSON.parse(await readFile(reportFile, "utf8"))
    : { error: `no report (exit ${code ?? signal}). The app's log:\n${log.split("\n").slice(-40).join("\n")}`, checks: [], consoleErrors: [], shots: [], facts: {} };
  return { report, log, exit: code ?? signal, home: runHome, screen: screen.seen, seconds };
}

/** Problems with how a run ended: the screen it took, a lost report, an audio device it opened. */
export async function runProblems(run) {
  const problems = [];
  if (run.screen.frontBefore === null) problems.push("the screen watch reported nothing");
  problems.push(...run.screen.faults);
  if (run.report.error) problems.push(run.report.error);
  if (/^prepare: /m.test(run.log)) problems.push("the Standalone opened an audio device");
  const settings = await readFile(join(run.home, "Library/Application Support/Stemista.settings"), "utf8").catch(() => "");
  if (!settings.includes('name="filterState"')) problems.push(`the Standalone did not save its state on quit (exit ${run.exit})`);
  return problems;
}
