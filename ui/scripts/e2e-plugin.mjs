/**
 * The whole chain through the real plugin, invisibly: npm run e2e:plugin at the repo root (after
 * `npm run plugin:full`). In a throwaway home, nothing of the user's in it:
 *
 *   - the fake Live of the bridge's tests (chain_live.py: 122 BPM, A minor), the real StemistaBridge
 *     inside it on an ephemeral port, which the engine reaches through STEMISTA_BRIDGE_PORT;
 *   - the real Stemista Standalone, its window never shown (standalone.mjs, the STEMISTA_STEPS
 *     hook), whose launcher reads engine.json in that home and starts the real engine (engine/.venv,
 *     fake provider: a synthesized song, real grid, key, render and send) on an ephemeral port;
 *   - the page driven through chain-steps.mjs, one line per step, PASS or FAIL:
 *       1 the page loads, ui.ready answers with a PluginState that names the build
 *       2 /health: the bridge connected; Live's key (A minor, 122 BPM) on screen
 *       3 a link + ADD TO QUEUE: the job reaches READY
 *       4 the song selected renders; stems.load reaches the player (4 stems, read)
 *       5 PLAY with LAUNCH BAR: armed, then playing on the internal clock, songBeat advancing
 *       6 mute and solo change the levels in st_transport
 *       7 SEND TO LIVE: the fake Live holds the 4 stems and FULL MIX
 *       8 ⌘-wheel (px and lines) and a pinch (gesturestart/change/end) zoom around the pointer
 *       9 a drag on the ruler draws a loop; PlayerState.loop is it (stems.loop reached the StemPlayer)
 *      10 its edge dragged resizes it, PlayerState.loop follows, and played it wraps inside it
 *      11 LOOP off, a click on a lane sets the start, and PLAY starts from it
 *      12 pictures of the real web view in ui/shots-real/ (git-ignored), with their audit
 *   - and the user's Mac untouched: their Stemista files hashed before and after, whoever listens on their
 *     9881 and 9882 the same after (only looked at with lsof, never connected to), the app never
 *     the active one nor on their screen, every process of the run gone.
 *
 * `--dry-run` rehearses the same steps in headless Chromium first: the built page with a JUCE
 * backend of Node's, where the UI's mock plugin plays the plugin and its `engine` command goes to
 * the real engine (started here, as the plugin would) and the real bridge on the fake Live. It
 * proves the steps and the engine's side before a run of the real app.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditPage } from "./audit.mjs";
import { testKit } from "./chain-kit.mjs";
import { chainSteps } from "./chain-steps.mjs";
import { bundleProblem, changes, freePort, userFiles, repo, runProblems, runStandalone, stepsSource, uiRoot, writeEngineJson } from "./standalone.mjs";

const DRY = process.argv.includes("--dry-run");
const PYTHON = join(repo, "engine/.venv/bin/python");
const ENGINE_PORT = await freePort();
/** The user's engine and their Live's bridge: whoever listens there must be the same after the run. Never connected to. */
const USER_PORTS = [9882, 9881];
const outDir = join(uiRoot, "shots-real");
const LINK = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const LAYOUT = ["VOCALS", "DRUMS", "BASS", "OTHER", "FULL MIX"];

const STEPS = [
  ["1", "the page loads; ui.ready answers with a PluginState that names the build"],
  ["2", "/health: the bridge connected; Live's key (A minor, 122 BPM) on screen"],
  ["3", "a link + ADD TO QUEUE: the job reaches READY in the queue"],
  ["4", "the song selected renders; stems.load reaches the player (4 stems, read)"],
  ["5", "PLAY with LAUNCH BAR: armed, then playing on the internal clock, songBeat advancing"],
  ["6", "mute and solo change the levels in st_transport"],
  ["7", "SEND TO LIVE: the fake Live holds the 4 stems and FULL MIX"],
  ["8", "⌘-wheel (px, lines) and a pinch (gesture events) zoom around the pointer"],
  ["9", "a drag on the ruler draws a loop; PlayerState.loop is it"],
  ["10", "an edge drag resizes it; PlayerState.loop follows; the player wraps in it"],
  ["11", "LOOP off: a click on a lane sets the start; PLAY starts from it"],
  ["12", "pictures of the web view, with their audit"],
  ["safe", "the user's Mac untouched: files, ports, screen, processes"],
];
const checks = Object.fromEntries(STEPS.map(([k]) => [k, []]));
const check = (step, name, ok, detail = "") => checks[step].push({ name, ok: !!ok, detail: String(detail ?? "") });
const fail = (message) => {
  console.error(`\ne2e:plugin: ${message}\n`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Who listens on `port` on this Mac: { pid, command } or null. lsof only reads the kernel's table. */
function listener(port) {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8" });
    const pid = Number(out.match(/^p(\d+)/m)?.[1]);
    return pid ? { pid, command: out.match(/^c(.*)$/m)?.[1] ?? "?" } : null;
  } catch {
    return null;
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The engine of this run: what listens on ENGINE_PORT runs `-m stemista_engine` with this run's STEMISTA_HOME. Null for anything else. */
function ourEngine(home) {
  const owner = listener(ENGINE_PORT);
  if (!owner) return null;
  let withEnv;
  try {
    withEnv = execFileSync("ps", ["eww", "-o", "command=", "-p", String(owner.pid)], { encoding: "utf8" });
  } catch {
    return null;
  }
  if (!withEnv.includes("-m stemista_engine") || !` ${withEnv} `.includes(` STEMISTA_HOME=${home} `)) return null;
  return { pid: owner.pid, provider: withEnv.match(/STEMISTA_PROVIDER=(\S+)/)?.[1] ?? null, bridgePort: withEnv.match(/STEMISTA_BRIDGE_PORT=(\S+)/)?.[1] ?? null };
}

/** The fake Live, its bridge on an ephemeral port; `dump()` is the set as it is now. */
async function startFakeLive(logFile) {
  const child = spawn("python3", ["-B", join(uiRoot, "scripts/chain_live.py")], { stdio: ["pipe", "pipe", "pipe"] });
  let errors = "";
  child.stderr.on("data", (c) => (errors += c));
  const lines = [];
  const waiting = [];
  let buffered = "";
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      if (!line.trim()) continue;
      const next = waiting.shift();
      if (next) next(line);
      else lines.push(line);
    }
  });
  const next = (timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      if (lines.length) return resolve(lines.shift());
      const timer = setTimeout(() => reject(new Error(`the fake Live did not answer: ${errors.slice(-1500)}`)), timeoutMs);
      waiting.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  const ready = JSON.parse(await next(15_000));
  return {
    port: ready.listening,
    child,
    async dump() {
      child.stdin.write("dump\n");
      return JSON.parse(await next());
    },
    async stop() {
      if (child.exitCode === null) child.stdin.end("quit\n");
      for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
      if (child.exitCode === null) child.kill("SIGKILL");
      await writeFile(logFile, errors);
    },
  };
}

/** The engine the dry run starts itself, as the plugin's launcher would: engine.json's command, its environment. */
function startEngine(env, logFile) {
  const child = spawn(PYTHON, ["-m", "stemista_engine"], { env: { ...env, STEMISTA_PORT: String(ENGINE_PORT), PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (c) => (log += c));
  child.stderr.on("data", (c) => (log += c));
  return {
    child,
    async stop() {
      child.kill("SIGTERM");
      for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
      if (child.exitCode === null) child.kill("SIGKILL");
      await writeFile(logFile, log);
    },
  };
}

/** The real engine's HTTP API, as the plugin's `engine` command calls it. */
async function engineHttp(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${ENGINE_PORT}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(600_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: null };
  }
}

/**
 * The dry run's page: ui/dist in headless Chromium with a JUCE backend of Node's. st_command goes to
 * the UI's mock plugin (its engine the real one), st_test is answered here, and the plugin's events
 * come back to the page. Resolves with the page's report.
 */
async function rehearse(dir, source) {
  const { chromium } = await import("playwright");
  const { createServer: createViteServer, preview } = await import("vite");
  // vite.config.ts defines it for the page; the mock loaded here in Node reads it too.
  globalThis.__ST_VERSION__ ??= "0.1.0";
  const vite = await createViteServer({ root: uiRoot, logLevel: "error", server: { middlewareMode: true }, appType: "custom" });
  const { createMockPlugin } = await vite.ssrLoadModule("/src/bridge/mock/index.ts");
  const server = await preview({ root: uiRoot, logLevel: "error", preview: { port: 4337, strictPort: false, open: false } });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 2 });
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  const plugin = createMockPlugin({ scene: "first-run", latency: 0, tickMs: 33, engine: engineHttp });
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  await page.exposeFunction("__dryInvoke", async (json) => {
    const { name, params } = JSON.parse(json);
    const p = params[0] ?? {};
    if (name === "st_command") return JSON.stringify(await plugin.send(p));
    if (name !== "st_test") return JSON.stringify({ ok: false, error: `no native function ${name}` });
    if (p.op === "snapshot") {
      await page.screenshot({ path: join(dir, `${p.name}.png`) });
      return JSON.stringify({ ok: true });
    }
    if (p.op === "audio") {
      await sleep(p.seconds * 1000);
      return JSON.stringify({ ok: true });
    }
    if (p.op === "log") return JSON.stringify({ ok: true });
    if (p.op === "quit") {
      finish(p.report);
      return JSON.stringify({ ok: true });
    }
    return JSON.stringify({ ok: false, error: `st_test: unknown op ${p.op}` });
  });
  await page.addInitScript(() => {
    const listeners = new Map();
    const fire = (id, payload) => (listeners.get(id) ?? []).slice().forEach((fn) => fn(payload));
    window.__dryFire = fire;
    window.__JUCE__ = {
      initialisationData: { pluginVersion: ["0.1.0"], pluginBuild: ["0.1.0 (0) · dry-run"], wrapper: ["Standalone"] },
      backend: {
        addEventListener(id, fn) {
          listeners.set(id, [...(listeners.get(id) ?? []), fn]);
          return [id, fn];
        },
        removeEventListener([id, fn]) {
          listeners.set(id, (listeners.get(id) ?? []).filter((f) => f !== fn));
        },
        emitEvent(id, payload) {
          if (id !== "__juce__invoke") return;
          window.__dryInvoke(JSON.stringify({ name: payload.name, params: payload.params })).then((result) => fire("__juce__complete", { promiseId: payload.resultId, result: JSON.parse(result) }));
        },
      },
    };
  });
  const forward = (id) => (payload) => page.evaluate(([i, p]) => window.__dryFire?.(i, p), [id, payload]).catch(() => {});
  // The mock's build is "<version> (mock)"; the real plugin's names its commit count: say the dry run's in the same shape.
  plugin.on("state", (s) => forward("st_state")({ ...s, build: "0.1.0 (0) · dry-run" }));
  plugin.on("transport", forward("st_transport"));
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForSelector("[data-plugin]");
  await page.evaluate(source);
  let guard;
  const timedOut = new Promise((resolve) => {
    guard = setTimeout(() => resolve({ error: "the dry run's steps did not finish in 10 minutes", checks: [], shots: [], consoleErrors: [], facts: {} }), 600_000);
  });
  const report = await Promise.race([done, timedOut]);
  clearTimeout(guard);
  report.consoleErrors = [...(report.consoleErrors ?? []), ...consoleErrors];
  plugin.dispose();
  await browser.close();
  await server.close();
  await vite.close();
  return report;
}

// --- before --------------------------------------------------------------------------------------
if (!DRY) {
  const unbuilt = await bundleProblem();
  if (unbuilt) fail(unbuilt);
} else if (!existsSync(join(uiRoot, "dist/index.html"))) fail("no ui/dist: run `npm run build` in ui/ first");
if (!existsSync(PYTHON)) fail(`no engine virtualenv at ${join(repo, "engine/.venv")}: run \`uv sync --directory engine\``);
const userListeners = USER_PORTS.map((port) => listener(port));
const before = await userFiles();
const work = await mkdtemp(join(tmpdir(), "stemista-e2e-plugin-"));
const appDir = join(work, "app");
const home = join(appDir, "home");
await mkdir(home, { recursive: true });
console.log(`${DRY ? "dry run (headless Chromium, the plugin played by the mock)" : "real Standalone"}; run folder ${work}`);

let live = null;
let run = null;
let engine = null;
let enginePid = null;
let report = null;
const facts = {};
try {
  live = await startFakeLive(join(work, "fake-live.log"));
  facts.setBefore = await live.dump();
  const shell = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("STEMISTA_")));
  const engineEnv = { STEMISTA_PROVIDER: "fake", STEMISTA_FAKE_DELAY: "0.3", STEMISTA_HOME: home, STEMISTA_BRIDGE_PORT: String(live.port) };
  const source = stepsSource(testKit, auditPage, chainSteps, { link: LINK, strictArm: !DRY });

  if (DRY) {
    engine = startEngine({ ...shell, HOME: home, ...engineEnv }, join(work, "engine.log"));
    // As the plugin's launcher waits for GET /health after it starts the engine.
    for (let i = 0; i < 300 && (await engineHttp("GET", "/health").catch(() => null))?.status !== 200; i++) await sleep(200);
    await mkdir(appDir, { recursive: true });
    report = await rehearse(appDir, source);
  } else {
    run = await runStandalone(appDir, {
      source,
      env: engineEnv,
      timeoutMs: 420_000,
      prepare: (h) => writeEngineJson(h, ENGINE_PORT, [PYTHON, "-m", "stemista_engine"]),
    });
    report = run.report;
    facts.app = { exit: run.exit, seconds: run.seconds, screen: run.screen };
    facts.appLog = run.log.split("\n").filter((l) => /^(steps|stems|engine|editor|snapshot|drag|instance)/.test(l)).slice(-60);
    const engineLog = await readFile(join(home, "Library/Logs/Stemista/engine.log"), "utf8").catch(() => "");
    facts.engineLogTail = engineLog.split("\n").slice(-12).join("\n");
    const ours = ourEngine(home);
    enginePid = ours?.pid ?? null;
    check("2", `the plugin's launcher started the real engine from engine.json on ${ENGINE_PORT}, fake provider, the fake Live's bridge port`, ours && ours.provider === "fake" && ours.bridgePort === String(live.port), JSON.stringify(ours) + " | " + engineLog.split("\n").filter(Boolean).slice(0, 2).join(" | "));
  }
  facts.page = report.facts;
  facts.shots = (report.shots ?? []).map(({ name, truncated, minFont, contrast, clipped }) => ({ name, truncated, minFont, minContrast: contrast?.min, clipped }));
  for (const c of report.checks ?? []) check(c.step in checks ? c.step : "safe", c.name, c.ok, c.detail);
  if (report.error) check("safe", "the page's steps ran to the end", false, report.error);
  for (const e of report.consoleErrors ?? []) check("safe", `no console error`, false, e);

  // --- 7 in the fake Live itself ------------------------------------------------------------------
  const set = await live.dump();
  facts.setAfter = set;
  const added = set.tracks.slice(2, 7);
  const title = report.facts?.player ? (await engineHttp("GET", `/songs/${report.facts.player.songId}`).catch(() => ({ json: {} }))).json?.title : null;
  check("7", "the fake Live holds VOCALS, DRUMS, BASS, OTHER and FULL MIX after the selected Keys track", set.tracks[0]?.name === "Drums" && set.tracks[1]?.name === "Keys" && added.map((t) => t.name.split(" · ")[0]).join() === LAYOUT.join() && set.tracks.at(-1)?.name === "Pads", set.tracks.map((t) => t.name).join(" | "));
  check("7", "each track named after the song, one clip each, FULL MIX muted", title && added.every((t) => t.name.endsWith(` · ${title}`) && t.clips.length === 1) && added[4]?.mute === true && added.slice(0, 4).every((t) => !t.mute), JSON.stringify(added.map((t) => [t.name, t.mute, t.clips.length])));
  const starts = new Set(added.map((t) => t.clips[0]?.startBeat));
  check("7", "the clips start together, song bar 1 on Live's bar 1", starts.size === 1 && [...starts][0] <= 0, [...starts].join(", "));
  check("7", "the clips are the render's files, in the run's home", added.every((t) => (t.clips[0]?.file ?? "").startsWith(home)), added.map((t) => t.clips[0]?.file).join(" | "));
} catch (e) {
  check("safe", "the run", false, e.stack ?? e.message);
} finally {
  await live?.stop().catch(() => {});
  await engine?.stop().catch(() => {});
  const left = ourEngine(home);
  if (left) {
    enginePid = left.pid;
    process.kill(left.pid, "SIGTERM");
    for (let i = 0; i < 50 && alive(left.pid); i++) await sleep(100);
    if (alive(left.pid)) process.kill(left.pid, "SIGKILL");
  }
  await sleep(300);
}

// --- 12: the pictures --------------------------------------------------------------------------------
await mkdir(outDir, { recursive: true });
const prefix = DRY ? "dry-" : "";
for (const f of await readdir(outDir)) if (f.startsWith(prefix ? "dry-e2e-" : "e2e-")) await rm(join(outDir, f));
for (const shot of report?.shots ?? []) {
  const file = join(appDir, `${shot.name}.png`);
  if (!existsSync(file)) {
    check("12", `${shot.name}: written`, false);
    continue;
  }
  await copyFile(file, join(outDir, `${prefix}${shot.name}.png`));
  const broken = [
    ["nothing spills or is cut", shot.clipped.length === 0, shot.clipped.slice(0, 4).join("; ")],
    ["no text under 3:1", shot.contrast.below3.length === 0, JSON.stringify(shot.contrast.below3.slice(0, 3))],
    ["disabled is a colour, never opacity", shot.dimmed.length === 0, shot.dimmed.join("; ")],
    ["every control has a name", shot.unnamed.length === 0, shot.unnamed.join("; ")],
  ].filter(([, ok]) => !ok);
  check("12", `${prefix}${shot.name}.png: ${broken.length ? broken.map(([r]) => r).join(", ") : "written, every rule holds"}`, broken.length === 0, broken.map(([r, , d]) => `${r}: ${d}`).join("; "));
}
if (!(report?.shots ?? []).length) check("12", "pictures taken", false);

// --- safe: what the run left ------------------------------------------------------------------------
const after = await userFiles();
const changed = changes(before, after);
check("safe", `the user's Stemista files unchanged (${Object.keys(before).length} hashed or listed)`, changed.length === 0, changed.join("; "));
USER_PORTS.forEach((port, i) => {
  const was = userListeners[i];
  const is = listener(port);
  const who = (o) => (o ? `${o.command} pid ${o.pid}` : "nothing");
  check("safe", `the user's 127.0.0.1:${port} untouched: ${who(was)} before, the same after`, (was?.pid ?? null) === (is?.pid ?? null), `after: ${who(is)}`);
});
const portOwner = listener(ENGINE_PORT);
check("safe", `127.0.0.1:${ENGINE_PORT}, this run's engine port, free again`, !portOwner, portOwner ? `${portOwner.command} pid ${portOwner.pid}` : "");
check("safe", "the fake Live exited", !live || live.child.exitCode !== null || live.child.signalCode !== null);
if (enginePid) check("safe", "the engine the plugin started is stopped", !alive(enginePid), `pid ${enginePid}`);
if (run) {
  for (const p of await runProblems(run)) check("safe", p, false);
  check("safe", `the app never showed a window nor became the active app (frontmost: ${run.screen.frontBefore})`, run.screen.faults.length === 0 && run.screen.frontBefore !== null, run.screen.faults.join("; "));
}

// --- the report ---------------------------------------------------------------------------------------
const failed = [];
console.log("");
for (const [step, title] of STEPS) {
  const list = checks[step];
  const ok = list.length > 0 && list.every((c) => c.ok);
  if (!ok) failed.push(step);
  console.log(`${ok ? "PASS" : "FAIL"} ${step.padEnd(5)} ${title}${list.length ? "" : " (not reached)"}`);
  for (const c of list) console.log(c.ok ? `       ok ${c.name}` : `       x  ${c.name}${c.detail ? `: ${c.detail.slice(0, 600)}` : ""}`);
}
await writeFile(join(outDir, `${prefix}e2e-report.json`), `${JSON.stringify({ dryRun: DRY, steps: Object.fromEntries(STEPS.map(([k, title]) => [k, { title, checks: checks[k] }])), facts }, null, 2)}\n`);
console.log(`\npictures and ${prefix}e2e-report.json in ${outDir}; logs in ${work}`);
if (failed.length) fail(`${failed.length} of ${STEPS.length} failed: ${failed.join(", ")}. The run folder stays: ${work}`);
await rm(work, { recursive: true, force: true });
console.log(`e2e:plugin${DRY ? " --dry-run" : ""}: all ${STEPS.length} pass`);
process.exit(0);
