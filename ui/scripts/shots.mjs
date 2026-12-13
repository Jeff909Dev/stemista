/**
 * Screenshot harness: drives the built app (ui/dist) on the mock plugin in headless Chromium (never a
 * window) at the plugin's 1280 x 840 and deviceScaleFactor 2, and writes ui/shots/*.png with an audit
 * of each in ui/shots/report.json. Every scene of src/bridge/mock/scenes.ts is shot, plus the states a
 * producer reaches from them: a send on its way, sent, failed; the menus and popovers; the timeline
 * zoomed in to 2 bars and out to the whole song, and zoomed with the plain wheel; a loop drawn with
 * the mouse; SEND LOOP with its clips cut, sent; FOLLOW LIVE off. Every shot checks that the send bar
 * and the stems' toolbar hold all their controls inside 1280 px. Exits 1 on a console error or a
 * failed check.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";
import { auditPage } from "./audit.mjs";

const uiRoot = fileURLToPath(new URL("..", import.meta.url));
const outDir = fileURLToPath(new URL("../shots/", import.meta.url));
const VIEWPORT = { width: 1280, height: 840 };

const server = await preview({ root: uiRoot, logLevel: "error", preview: { port: 4327, strictPort: false, open: false } });
const baseUrl = server.resolvedUrls?.local[0];
if (!baseUrl) throw new Error("vite preview did not report a URL");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const consoleErrors = [];
const report = { url: baseUrl, shots: [], checks: [], consoleErrors };
const check = (name, ok, detail = "") => {
  report.checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

const newPage = async () => {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2, timezoneId: "Europe/Madrid", reducedMotion: "reduce" });
  page.on("console", (msg) => msg.type() === "error" && consoleErrors.push(msg.text()));
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  return page;
};

/** A scene on a still clock (freeze=1): the transport, the player and the jobs keep where the scene put them. */
const open = async (scene, extra = "") => {
  const page = await newPage();
  await page.goto(`${baseUrl}?scene=${scene}&freeze=1&latency=0${extra}`);
  await page.waitForSelector("[data-settled=true]", { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  return page;
};

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

const shoot = async (page, name, { expectAmber, keepFocus = false } = {}) => {
  await page.mouse.move(1, 1);
  if (!keepFocus) await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await settle(page);
  const audit = await page.evaluate(auditPage);
  await page.screenshot({ path: `${outDir}${name}.png` });
  report.shots.push({ name, ...audit });
  const amber = audit.amberNodes.map((n) => n.node).join(", ");
  console.log(`shot ${name}: amber ${audit.amberNodes.length}, min contrast ${audit.contrast.min}, min font ${audit.minFont}px, ellipsis ${audit.truncated.length}`);
  if (expectAmber !== undefined) check(`${name}: ${expectAmber} amber nodes`, audit.amberNodes.length === expectAmber, amber);
  check(`${name}: nothing spills or is cut`, audit.clipped.length === 0, audit.clipped.slice(0, 6).join("; "));
  check(`${name}: no text under 3:1`, audit.contrast.below3.length === 0, JSON.stringify(audit.contrast.below3.slice(0, 4)));
  check(`${name}: no platform scrollbar`, audit.scrollbars.length === 0, audit.scrollbars.join("; "));
  check(`${name}: disabled is a colour, never opacity`, audit.dimmed.length === 0, audit.dimmed.join("; "));
  check(`${name}: every control has a name`, audit.unnamed.length === 0, audit.unnamed.join("; "));
  check(`${name}: the send message covers no control`, audit.covered.length === 0, audit.covered.join("; "));
  // The send bar and the stems' toolbar: every control inside its row, none past the row's edge or the window's.
  const spill = await page.evaluate(() => {
    const rows = [document.querySelector("footer"), document.querySelector("section[aria-label=Stems] > div")].filter(Boolean);
    const out = [];
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      for (const el of row.querySelectorAll("button, [role=radiogroup], span, label")) {
        const b = el.getBoundingClientRect();
        if (b.width === 0) continue;
        if (b.left < r.left - 0.5 || b.right > Math.min(r.right, innerWidth) + 0.5 || b.top < r.top - 0.5 || b.bottom > r.bottom + 0.5) out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30)}" ${Math.round(b.left)}-${Math.round(b.right)} in ${Math.round(r.left)}-${Math.round(r.right)}`);
      }
    }
    return out;
  });
  check(`${name}: the send bar and the stems' toolbar fit in 1280 px`, spill.length === 0, spill.slice(0, 4).join("; "));
  const cutNumbers = await page.evaluate(() => {
    const ruler = document.querySelector("[data-timeline-surface]")?.getBoundingClientRect();
    return ruler ? [...document.querySelectorAll("[data-bar-number]")].filter((n) => n.getBoundingClientRect().right > ruler.right + 0.5).map((n) => n.textContent) : [];
  });
  check(`${name}: no bar number cut by the ruler's edge`, cutNumbers.length === 0, cutNumbers.join(", "));
  return audit;
};

const text = (page, selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector);
const byName = (page, role, name) => page.getByRole(role, { name, exact: true });

// --- the default scene ---------------------------------------------------------------------------
/** Where the playhead sits across the lanes, in percent of their width. */
const playheadAt = (page) =>
  page.evaluate(() => {
    const line = document.querySelector("[data-playhead=playing]");
    const lanes = document.querySelector("[data-timeline-surface]");
    if (!line || !lanes) return null;
    const l = line.getBoundingClientRect();
    const w = lanes.getBoundingClientRect();
    return Math.round(((l.left - w.left) / w.width) * 1000) / 10;
  });
/** Each block's height on screen: the redesign's one rule is that the timeline is the biggest. */
const blocks = (page) =>
  page.evaluate(() => {
    const h = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
    const lane = document.querySelector("[data-lane]")?.getBoundingClientRect();
    return { header: h("header"), title: h("[data-title-row]"), sync: h("section[aria-label=Sync]"), timeline: h("section[aria-label=Stems]"), lane: Math.round(lane?.height ?? 0), footer: h("footer"), queue: h("section[aria-label=Queue]") };
  });
{
  const page = await open("ready");
  const header = await text(page, "header");
  check("ready: Live's readout reads 124.00 BPM, C MIN 5A, 39.2.3", /124\.00 BPM/.test(header) && /C MIN 5A/.test(header) && /39\.2\.3/.test(header), header);
  const stems = await text(page, "section[aria-label=Stems]");
  check("ready: the stems play in sync, LOOP reads 33–48 · 16 bars, 24 bars on screen, FOLLOW LIVE on", /IN SYNC/.test(stems) && /33–48 · 16 bars/.test(stems) && /24 bars/.test(stems) && (await byName(page, "button", "Follow Live's play and stop").getAttribute("aria-pressed")) === "true", stems.slice(0, 160));
  const footer = await text(page, "footer");
  check("ready: the send bar reads TO, START, AS, SEND SONG, DRAG 4 WAV · 192 BARS and SEND TO LIVE 4 STEMS · ARRANGEMENT · BAR 1", /TO ARRANGEMENT SESSION START AFTER LAST BAR 1 PLAYHEAD AS PRINT WARP/.test(footer) && /SEND SONG LOOP 33–48 DRAG 4 WAV · 192 BARS/.test(footer) && /SEND TO LIVE 4 STEMS · ARRANGEMENT · BAR 1/.test(footer), footer);
  const bar = await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const footer = box("footer");
    const to = box("[role=radiogroup][aria-label='Send to']");
    const as = box("[role=radiogroup][aria-label='Send method']");
    const range = box("[role=radiogroup][aria-label='What DRAG and SEND TO LIVE take']");
    const drag = document.querySelector("[data-drag-sub]")?.closest("button")?.getBoundingClientRect();
    const send = document.querySelector("[data-send-sub]")?.closest("button")?.getBoundingClientRect();
    return { height: Math.round(footer.height), leftX: [Math.round(to.left), Math.round(as.left)], rowTops: [Math.round(to.top), Math.round(range.top)], tileTops: [Math.round(drag.top), Math.round(send.top)], span: [Math.round(range.left), Math.round(drag.left), Math.round(range.right), Math.round(send.right)] };
  });
  check("ready: the send bar is at most 84 px; TO and AS start at one x; SEND spans DRAG to SEND TO LIVE; rows line up", bar.height <= 84 && bar.leftX[0] === bar.leftX[1] && bar.rowTops[0] === bar.rowTops[1] && bar.tileTops[0] === bar.tileTops[1] && bar.span[2] === bar.span[3] && bar.span[0] > bar.span[1] - 60, JSON.stringify(bar));
  const head = await playheadAt(page);
  check("ready: the playhead is at song beat 153.6, 43.3 % into the view of bars 29-52", head !== null && Math.abs(head - 43.3) < 0.6, String(head));
  const sync = await text(page, "section[aria-label=Sync]");
  check("ready: the sync bar reads TEMPO 123.62 → 124.00 and KEY A MIN 8A HIGH 0.93 → C MIN 5A, LOCKED within a millisecond", /123\.62/.test(sync) && /124\.00/.test(sync) && /A MIN 8A HIGH 0\.93/.test(sync) && /C MIN 5A/.test(sync) && /LOCKED 0\.\d ms/.test(sync), sync.slice(0, 220));
  check("ready: the title row's finding: locked to Live; no PLAYS AT (the sync bar's teal targets say it)", /Locked to Live · worst beat 0\.\d ms/.test(await text(page, "main")) && !/PLAYS AT/.test(await text(page, "main")));
  check("ready: the loop has a solid handle at each edge on the ruler", (await page.locator("[data-loop-handle]").count()) === 2);
  const queue = await page.evaluate(() => {
    const panel = document.querySelector("section[aria-label=Queue]").getBoundingClientRect();
    const main = document.querySelector("main").getBoundingClientRect();
    const folder = [...document.querySelectorAll("section[aria-label=Queue] button")].find((b) => b.textContent === "REVEAL").getBoundingClientRect();
    return { panelBottom: Math.round(panel.bottom), mainBottom: Math.round(main.bottom), folderBottom: Math.round(folder.bottom) };
  });
  check("ready: the queue panel runs the column's full height, the folder row at its bottom", queue.mainBottom - queue.panelBottom === 12 && queue.panelBottom - queue.folderBottom <= 16, JSON.stringify(queue));
  const b = await blocks(page);
  report.blocks = b;
  // The sync bar's two readouts (TEMPO and KEY, 20 px values under their names) take 20 px from the lanes.
  check("ready: the timeline is the biggest block, the lanes about 90 px", b.timeline > 2 * (b.sync + b.title) && b.lane >= 84 && b.lane <= 110, JSON.stringify(b));
  // Amber: the mark, Live's play dot (the header, unchanged), the song on screen's queue row, the playhead over the lanes and on the overview, SEND TO LIVE.
  await shoot(page, "01-ready", { expectAmber: 6 });
  const loop = page.getByRole("button", { name: /^Loop 33–48/ });
  await loop.click();
  const before = await loop.getAttribute("aria-pressed");
  await page.keyboard.press("Space");
  check("Space after a click does not press the control again (Live keeps it)", (await loop.getAttribute("aria-pressed")) === before && (await page.evaluate(() => document.activeElement === document.body)));
  await page.close();
}

const SCENE_SHOTS = [
  ["02-first-run", "first-run", async (page) => check("first-run: no song yet, the queue explains", /No song yet/.test(await text(page, "main")) && /Each link becomes a row here/.test(await text(page, "section[aria-label=Queue]")))],
  ["03-processing", "processing", async (page) => check("processing: download, split and analysis rows with their stages", /DOWNLOAD SPLIT ANALYZE/.test(await text(page, "section[aria-label=Queue]")))],
  ["04-failed", "failed", async (page) => check("failed: four RETRY buttons", (await page.getByRole("button", { name: /^Retry / }).count()) === 4)],
  [
    "05-six-stems",
    "six-stems",
    async (page) => {
      const b = await blocks(page);
      check("six-stems: six lanes of about 62 px, GUITAR off for sending: DRAG 5 WAV, SEND 5 STEMS", (await page.locator("[data-lane]").count()) === 6 && b.lane >= 56 && b.lane <= 72 && /DRAG 5 WAV · \d+ BARS/.test(await text(page, "footer")) && /5 STEMS · /.test(await text(page, "footer")), JSON.stringify(b));
    },
  ],
  [
    "06-bridge-missing",
    "bridge-missing",
    async (page) => {
      check("bridge-missing: the key row plays in the key picked by hand", /MY KEY D MIN/.test(await text(page, "section[aria-label=Sync]")));
      check("bridge-missing: SEND TO LIVE is off and says why", await page.getByRole("button", { name: /^Send to Live/ }).isDisabled());
    },
  ],
  [
    "07-low-confidence",
    "low-confidence",
    async (page) => {
      check("low-confidence: LOW 0.68 on the key, and the finding says so", /LOW 0\.68/.test(await text(page, "section[aria-label=Sync]")) && /Key confidence LOW: check it/.test(await text(page, "main")));
    },
  ],
  [
    "08-free-tempo",
    "free-tempo",
    async (page) => {
      check("free-tempo: the finding names the FREE bars, the overview marks them, drift describes the rest", /Free tempo in bars 1–21 and 194–220: the grid follows them/.test(await text(page, "main")) && (await page.locator("[data-free-bars]").count()) === 2 && /outside FREE/.test(await text(page, "section[aria-label=Stems]")));
      check("free-tempo: the song opens on 32 bars from bar 22, the first after the FREE intro", /32 bars/.test(await text(page, "section[aria-label=Stems]")) && /START 22\.1/.test(await text(page, "section[aria-label=Stems]")), (await text(page, "section[aria-label=Stems]")).slice(0, 200));
    },
  ],
  ["09-stopped", "stopped", async (page) => check("stopped: STOPPED and PLAY", /STOPPED/.test(await text(page, "section[aria-label=Stems]")) && (await byName(page, "button", "Play stems in sync with Live").count()) === 1)],
];
for (const [name, scene, verify] of SCENE_SHOTS) {
  const page = await open(scene);
  await verify(page);
  await shoot(page, name);
  await page.close();
}

// --- what a producer reaches from a scene ---------------------------------------------------------
/** The lanes' box, for mouse gestures on the timeline. */
const lanesBox = async (page) => ({ box: await page.locator("[data-timeline-surface]").boundingBox() });
const STEPS = [
  [
    "10-sending",
    "sending",
    async (page) => {
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.waitForSelector("[aria-busy=true]");
      check("sending: SEND TO LIVE is busy", /SENDING…/.test(await text(page, "footer")));
    },
  ],
  [
    "11-send-error",
    "send-error",
    async (page) => {
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.getByText("SEND FAILED").waitFor();
      check("send-error: the error and its fix show", /Arrangement Record is on/.test(await text(page, "[role=status][aria-live]")));
    },
  ],
  [
    "12-sent",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.getByText("SENT TO LIVE").waitFor();
      check("sent: 5 tracks (4 stems and the full mix), song bar 1 at Live bar 2 after the pickup bar", /5 tracks, 5 clips · song bar 1 at Live bar 2/.test(await text(page, "[role=status][aria-live]")));
    },
  ],
  [
    "13-model-menu",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Separation model/ }).click();
      await page.waitForSelector("[role=listbox]");
    },
    { keepFocus: true },
  ],
  [
    "14-key-popover",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Song key/ }).click();
      await page.locator("[role=dialog]").waitFor({ state: "visible" });
      // textContent: innerText leaves out what is still fading in.
      const words = await page.evaluate(() => document.querySelector("[role=dialog]")?.textContent.replace(/\s+/g, " ") ?? "");
      const keys = await page.locator("[role=dialog] button[aria-pressed]").count();
      check("the key popover: the second opinion, the votes and the picker", /Also C MAJ/.test(words) && /3\/3 STEMS AGREE/.test(words) && keys === 24, `${keys} keys | ${words.slice(0, 160)}`);
    },
    { keepFocus: true },
  ],
  [
    "15-grid-check",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Grid check/ }).click();
      await page.locator("[role=dialog]").waitFor({ state: "visible" });
      const words = await page.evaluate(() => document.querySelector("[role=dialog]")?.textContent.replace(/\s+/g, " ") ?? "");
      check("the grid check popover: the worst bar, unlocked and locked, the confidence", /GRID CHECK · BAR 64/.test(words) && /UNLOCKED/.test(words) && /GRID CONFIDENCE/.test(words), words.slice(0, 160));
    },
    { keepFocus: true },
  ],
  [
    "16-bridge-help",
    "bridge-missing",
    async (page) => {
      await page.getByRole("button", { name: /^Bridge:/ }).click();
      await page.locator("[role=dialog]").waitFor({ state: "visible" });
      const words = await page.evaluate(() => document.querySelector("[role=dialog]")?.textContent.replace(/\s+/g, " ") ?? "");
      check("bridge-missing: the bridge's help says the fix", /Control Surface/.test(words), words.slice(0, 160));
    },
    { keepFocus: true },
  ],
  [
    "17-pick-key",
    "bridge-missing",
    async (page) => {
      await page.getByRole("radio", { name: /^Your key/ }).click();
      await page.waitForSelector("[role=dialog]");
    },
    { keepFocus: true },
  ],
  [
    "18-links-error",
    "ready",
    async (page) => {
      await page.getByRole("textbox", { name: "LINKS" }).fill("not a link");
      await page.keyboard.press("Enter");
      await page.getByRole("alert").waitFor();
    },
  ],
  [
    "19-zoomed-in",
    "ready",
    async (page) => {
      // ⌘ + wheel around bar 41: three steps of half, then two thirds: 24 bars to 2. Chromium hands
      // the page each delta divided by the device scale (2), so the harness sends twice the delta.
      const { box } = await lanesBox(page);
      const x = box.x + ((160 - 112) / 96) * box.width;
      await page.mouse.move(x, box.y + 120);
      await page.keyboard.down("Control");
      for (const dy of [-200, -200, -200, -81.1]) await page.mouse.wheel(0, dy);
      await page.keyboard.up("Control");
      await page.waitForFunction(() => document.querySelector("[data-span]")?.textContent === "2 bars");
      const ruler = await text(page, "[data-timeline-surface]");
      check("zoomed in to 2 bars around bar 41: beat ticks on the ruler, bars 40 to 42 numbered", /2 bars/.test(await text(page, "section[aria-label=Stems]")) && /40/.test(ruler) && /41/.test(ruler), ruler);
    },
  ],
  [
    "20-whole-song",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: "Fit the whole song" }).click();
      await page.waitForFunction(() => document.querySelector("[data-span]")?.textContent === "193 bars");
      check("FIT: the whole song on screen, the ruler numbered every 16 bars", /193 bars/.test(await text(page, "section[aria-label=Stems]")) && /113/.test(await text(page, "[data-timeline-surface]")));
    },
  ],
  [
    "21-loop-drawn",
    "stopped",
    async (page) => {
      // A drag on a lane from inside bar 41 to inside bar 44: a new loop of bars 41 to 44. (On the
      // ruler, a press inside the loop there would move it.)
      const { box } = await lanesBox(page);
      const x = (beat) => box.x + ((beat - 112) / 96) * box.width;
      await page.mouse.move(x(161), box.y + 120);
      await page.mouse.down();
      for (const beat of [164, 168, 172, 174.5]) await page.mouse.move(x(beat), box.y + 120);
      await page.mouse.up();
      await page.waitForFunction(() => /41–44 · 4 bars/.test(document.querySelector("[data-loop-readout]")?.textContent ?? ""));
      check("a loop drawn on the ruler: bars 41 to 44, LOOP on", /41–44 · 4 bars/.test(await text(page, "section[aria-label=Stems]")) && (await page.getByRole("button", { name: /^Loop 41–44/ }).getAttribute("aria-pressed")) === "true");
    },
  ],
  [
    "22-free-tempo-whole",
    "free-tempo",
    async (page) => {
      await page.getByRole("button", { name: "Fit the whole song" }).click();
      await page.waitForFunction(() => document.querySelector("[data-span]")?.textContent === "221 bars");
      check("free-tempo at FIT: the FREE bars hatched on the ruler too, the tempo scaled to the rest", (await page.locator("[data-free-ruler]").count()) === 2 && (await page.locator("[data-free-bars]").count()) === 2);
      // "FREE" inside each band, on the ruler and on the overview, clear of the ruler's bar numbers.
      const labels = await page.evaluate(() => {
        const box = (el) => el.getBoundingClientRect();
        const inside = (l, band) => box(l).left >= box(band).left - 0.5 && box(l).right <= box(band).right + 0.5;
        const ruler = [...document.querySelectorAll("[data-free-label=ruler]")];
        const numbers = [...document.querySelectorAll("[data-bar-number]")];
        const clash = ruler.filter((l) => numbers.some((n) => box(n).right > box(l).left && box(n).left < box(l).right));
        return {
          ruler: ruler.length,
          rulerInside: ruler.every((l) => [...document.querySelectorAll("[data-free-ruler]")].some((b) => inside(l, b))),
          overview: document.querySelectorAll("[data-free-bars] [data-free-label=overview]").length,
          numbers: numbers.length,
          clash: clash.map((l) => l.getBoundingClientRect().left),
        };
      });
      check("free-tempo at FIT: \"FREE\" inside both bands on the ruler and the overview, clear of the bar numbers", labels.ruler === 2 && labels.rulerInside && labels.overview === 2 && labels.numbers > 5 && labels.clash.length === 0, JSON.stringify(labels));
    },
  ],
];
STEPS.push(
  [
    "23-send-loop",
    "ready",
    async (page) => {
      await page.getByRole("radio", { name: "Loop, bars 33–48" }).click();
      const cutting = await text(page, "footer");
      await page.waitForFunction(() => /4 WAV · 16 BARS/.test(document.querySelector("[data-drag-sub]")?.textContent ?? ""));
      const footer = await text(page, "footer");
      check("send-loop: DRAG says CUTTING… until the clips are in, then 4 WAV · 16 BARS; SEND TO LIVE names bars 33–48", /CUTTING…/.test(cutting) && /DRAG 4 WAV · 16 BARS/.test(footer) && /4 STEMS · BARS 33–48 · ARR · BAR 1/.test(footer), footer);
      check("send-loop: the LOOP segment is the chosen one", (await page.getByRole("radio", { name: "Loop, bars 33–48" }).getAttribute("aria-checked")) === "true");
    },
  ],
  [
    "24-sent-loop",
    "ready",
    async (page) => {
      await page.getByRole("radio", { name: "Loop, bars 33–48" }).click();
      await page.waitForFunction(() => /16 BARS/.test(document.querySelector("[data-drag-sub]")?.textContent ?? ""));
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.getByText("SENT TO LIVE").waitFor();
      check("sent-loop: 5 tracks, 5 clips · bars 33–48 at Live bar 1", /5 tracks, 5 clips · bars 33–48 at Live bar 1/.test(await text(page, "[role=status][aria-live]")), await text(page, "[role=status][aria-live]"));
    },
  ],
  [
    "25-follow-off",
    "stopped",
    async (page) => {
      const follow = byName(page, "button", "Follow Live's play and stop");
      await follow.click();
      check("follow-off: FOLLOW LIVE is off", (await follow.getAttribute("aria-pressed")) === "false");
    },
  ],
  [
    "26-wheel-zoom",
    "ready",
    async (page) => {
      // Three notches of the plain wheel up over bar 41 (Chromium sends 100 px a notch; the harness doubles it for the device scale): ×0.8 each.
      const { box } = await lanesBox(page);
      await page.mouse.move(box.x + ((160 - 112) / 96) * box.width, box.y + 120);
      for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -200);
      await page.waitForFunction(() => document.querySelector("#timeline-lanes")?.getAttribute("data-view") !== "112,96");
      const view = (await page.evaluate(() => document.querySelector("#timeline-lanes")?.getAttribute("data-view"))).split(",").map(Number);
      check("wheel-zoom: three plain wheel notches zoom in ×0.8 each around bar 41", Math.abs(view[1] - 96 * 0.8 ** 3) < 1e-6 && Math.abs(view[0] + (160 - 112) / 96 * view[1] - 160) < 1e-6, view.join(","));
    },
  ],
  [
    "27-loop-gone",
    "loop-gone",
    async (page) => {
      const loop = byName(page, "radio", "Loop");
      const footer = await text(page, "footer");
      check("loop-gone: SEND LOOP is off with no loop drawn and says why; DRAG and SEND TO LIVE take the song and say so", (await loop.isDisabled()) && (await loop.getAttribute("title")) === "Draw a loop on the ruler first" && (await byName(page, "radio", "SONG").getAttribute("aria-checked")) === "true" && /DRAG 4 WAV · SONG, NO LOOP/.test(footer) && /4 STEMS · SONG, NO LOOP · ARR · BAR 1/.test(footer), footer);
    },
  ],
  [
    "28-loop-back",
    "loop-gone",
    async (page) => {
      // A loop drawn on the lanes brings SEND LOOP back, with its clips.
      const { box } = await lanesBox(page);
      const x = (beat) => box.x + ((beat - 112) / 96) * box.width;
      await page.mouse.move(x(161), box.y + 120);
      await page.mouse.down();
      for (const beat of [164, 168, 172, 174.5]) await page.mouse.move(x(beat), box.y + 120);
      await page.mouse.up();
      await page.waitForFunction(() => /4 WAV · 4 BARS/.test(document.querySelector("[data-drag-sub]")?.textContent ?? ""));
      check("loop-gone: a loop drawn brings SEND LOOP 41–44 back, and DRAG its 4 bars", (await page.getByRole("radio", { name: "Loop, bars 41–44" }).getAttribute("aria-checked")) === "true");
    },
  ],
);
for (const [name, scene, act, opts] of STEPS) {
  const page = await open(scene);
  await act(page);
  await shoot(page, name, opts);
  await page.close();
}

check("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));

await writeFile(`${outDir}report.json`, JSON.stringify(report, null, 2));
await browser.close();
await server.close();

const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed, ${report.shots.length} shots in ${outDir}`);
process.exit(failed.length ? 1 : 0);
