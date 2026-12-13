/**
 * What e2e-plugin.mjs runs inside the page before its steps (the family's
 * testKit, cut to what this chain needs). Sent as source text: no imports, no closures. `t` talks to
 * the plugin through the same JUCE backend the UI uses: st_command for the commands a step sends
 * itself (ui.ready, GET /health), and st_test, which the STEMISTA_STEPS hook adds (PluginEditor.cpp),
 * for pictures, audio blocks without a device, and the report. In the dry run (Chromium, a fake
 * backend) both land in Node instead.
 *
 * Input goes through the DOM (element clicks, the input's value with its input event), not AppKit
 * events: what is tested is the page, the plugin and the engine together, not WebKit's mouse.
 */
export function testKit(audit) {
  const backend = window.__JUCE__.backend;
  const pending = new Map();
  // Far above the page's own ids, which count up from 0 on the same completion event.
  let nextId = 1_000_000_000;
  backend.addEventListener("__juce__complete", (payload) => {
    const resolve = pending.get(payload?.promiseId);
    if (!resolve) return;
    pending.delete(payload.promiseId);
    resolve(payload.result);
  });
  const invoke = (name, params, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const resultId = nextId++;
      const timer = setTimeout(() => pending.delete(resultId) && reject(new Error(`${name} ${params.op ?? params.type} never answered`)), timeoutMs);
      pending.set(resultId, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      backend.emitEvent("__juce__invoke", { name, params: [params], resultId });
    });
  const test = async (params, timeoutMs) => {
    const r = await invoke("st_test", params, timeoutMs);
    if (r && r.ok === false) throw new Error(`st_test ${params.op}: ${r.error}`);
    return r;
  };

  const report = { userAgent: navigator.userAgent, facts: {}, shots: [], checks: [], consoleErrors: [], steps: [] };
  const consoleError = console.error.bind(console);
  console.error = (...args) => {
    report.consoleErrors.push(args.map(String).join(" "));
    consoleError(...args);
  };
  window.addEventListener("error", (e) => report.consoleErrors.push(String(e.error ?? e.message)));
  window.addEventListener("unhandledrejection", (e) => report.consoleErrors.push(String(e.reason)));

  // Every st_state and st_transport the plugin sends, from now on.
  const states = [];
  const ticks = [];
  backend.addEventListener("st_state", (s) => states.push({ at: performance.now(), ...s }));
  backend.addEventListener("st_transport", (tick) => {
    ticks.push({ at: performance.now(), ...tick });
    if (ticks.length > 2000) ticks.splice(0, 1000);
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nameOf = (el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
  const find = (selector, name, root = document) =>
    [...root.querySelectorAll(selector)].find((el) => (typeof name === "string" ? nameOf(el) === name : name.test(nameOf(el)))) ?? null;
  const must = (el, what) => {
    if (!el) throw new Error(`not found: ${what}`);
    return el;
  };

  const t = {
    report,
    states,
    ticks,
    sleep,
    find,
    must,
    text: (selector, root = document) => root.querySelector(selector)?.innerText.replace(/\s+/g, " ").trim() ?? "",
    button: (name, root) => must(find("button, [role=radio]", name, root), `button ${name}`),
    player: () => states.at(-1)?.player ?? null,
    tick: () => ticks.at(-1) ?? null,
    step: (text) => report.steps.push(text),
    /** A check of step `step` ("1".."8"): e2e-plugin.mjs prints one line a step. */
    check: (step, name, ok, detail = "") => report.checks.push({ step: String(step), name, ok: !!ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) }),
    async wait(ok, label, timeout = 15_000) {
      for (const until = Date.now() + timeout; Date.now() < until; await sleep(50)) if (ok()) return true;
      throw new Error(`timed out waiting for ${label}`);
    },
    /** Like wait, but false instead of throwing: the step goes on and its checks say what is missing. */
    async soon(ok, timeout = 15_000) {
      for (const until = Date.now() + timeout; Date.now() < until; await sleep(50)) if (ok()) return true;
      return false;
    },
    click(el) {
      el.click();
    },
    /** A controlled input's value, as typing leaves it: React hears the input event. */
    fill(input, value) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    /** One st_command, as the UI sends them: the plugin's answer. */
    command: (cmd, timeoutMs = 60_000) => invoke("st_command", cmd, timeoutMs),
    /** `seconds` of audio blocks through processBlock on a thread of the app's own (no device). Resolves when they are played. */
    audio: (seconds) => test({ op: "audio", seconds }, seconds * 1000 + 30_000),
    log: (line) => test({ op: "log", line }).catch(() => {}),
    async frames(n = 2) {
      for (let i = 0; i < n; i++) await Promise.race([new Promise((r) => requestAnimationFrame(() => r())), sleep(100)]);
    },
    /** The page as the plugin's web view paints it, written next to the steps file, with its audit. */
    async shoot(name) {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      await t.frames(3);
      report.shots.push({ name, ...audit() });
      await test({ op: "snapshot", name });
    },
    quit: () => test({ op: "quit", report }),
    async fail(error) {
      report.error = `${error?.message ?? error}${error?.stack ? ` at ${error.stack}` : ""}`;
      await test({ op: "quit", report });
    },
  };
  return t;
}
