/**
 * Screenshot harness: drives the built app (ui/dist) on the mock plugin in headless Chromium (never a
 * window) at the plugin's 1280 x 840 and deviceScaleFactor 2, and writes ui/shots/*.png with an audit
 * of each in ui/shots/report.json. Every scene of src/bridge/mock/scenes.ts is shot, plus the states a
 * producer reaches from them: a send on its way, sent, failed; the popovers and the list of songs; the
 * timeline zoomed in to 2 bars and out to the whole song, and with the plain wheel; loops drawn with
 * the mouse; the song or its loop sent; FOLLOW LIVE off; muted, soloed and left-out stems; a failed
 * render. Every shot checks that each row holds all its controls and that the rows' heads and bodies
 * share one left edge. Exits 1 on a console error or a failed check.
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
  page.setDefaultTimeout(5000);
  page.on("console", (msg) => msg.type() === "error" && consoleErrors.push(msg.text()));
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  return page;
};

/** A scene on a still clock (freeze=1): the transport, the player and the jobs keep where the scene put them. */
const open = async (scene, extra = "") => {
  const page = await newPage();
  await page.goto(`${baseUrl}?scene=${scene}&freeze=1&latency=0${extra}`);
  await page.waitForSelector("[data-settled=true]", { timeout: 5000 });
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
  check(`${name}: a message covers no control`, audit.covered.length === 0, audit.covered.join("; "));
  check(`${name}: no text under 10 px`, audit.minFont >= 10, String(audit.minFont));
  // Every row holds its controls, and every row's body starts where the lanes' waves do.
  const spill = await page.evaluate(() => {
    const out = [];
    const rows = [...document.querySelectorAll("header, footer, main > section[aria-label=Queue], main > section[aria-label=Sync], [data-lane-header]")];
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      const what = row.getAttribute("aria-label") ?? row.getAttribute("data-lane-header") ?? row.tagName.toLowerCase();
      for (const el of row.querySelectorAll("button, [role=radiogroup], span, h1, h2")) {
        // The songs' row scrolls: what is past its edge is one wheel away.
        if (el.closest("[role=dialog], ul") || el.classList.contains("sr-only")) continue;
        const b = el.getBoundingClientRect();
        if (b.width === 0) continue;
        if (b.left < r.left - 0.5 || b.right > r.right + 0.5 || b.top < r.top - 0.5 || b.bottom > r.bottom + 0.5) out.push(`${what}: ${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30)}" ${Math.round(b.left)}-${Math.round(b.right)} in ${Math.round(r.left)}-${Math.round(r.right)}`);
      }
      // No two controls of a row share a pixel (a lane's head is one drag button under its controls).
      const controls = [...row.querySelectorAll("button, [role=radiogroup]")].filter((el) => !el.closest("ul, [role=dialog]") && !(el.parentElement?.closest("[role=radiogroup]")) && !/^Drag [A-Z]+ to Live/.test(el.getAttribute("aria-label") ?? ""));
      const boxes = controls.map((el) => ({ name: el.getAttribute("aria-label") || el.textContent, b: el.getBoundingClientRect() })).filter((c) => c.b.width > 0);
      boxes.forEach((c, i) => boxes.slice(i + 1).forEach((d) => c.b.left < d.b.right - 0.5 && d.b.left < c.b.right - 0.5 && c.b.top < d.b.bottom - 0.5 && d.b.top < c.b.bottom - 0.5 && out.push(`${what}: "${c.name}" over "${d.name}"`)));
    }
    return out;
  });
  check(`${name}: every row holds its controls, none over another`, spill.length === 0, spill.slice(0, 4).join("; "));
  const over = await page.evaluate(() => {
    const panel = document.querySelector("[role=dialog]")?.getBoundingClientRect();
    const row = document.querySelector("[aria-haspopup=dialog][aria-expanded=true]")?.closest("[data-row]")?.getBoundingClientRect();
    return panel && row ? Math.round(Math.min(panel.bottom, row.bottom) - Math.max(panel.top, row.top)) : null;
  });
  check(`${name}: a popover opens clear of its row`, over === null || over <= 0, String(over));
  const bodies = await page.evaluate(() => [...document.querySelectorAll("[data-row-body], [data-overview], [data-timeline-surface], [data-lane]")].map((el) => Math.round(el.getBoundingClientRect().left)));
  check(`${name}: every row's body starts at one x`, new Set(bodies).size === 1, bodies.join(", "));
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
/** Each row's height on screen: the lanes must stay the biggest block by far. */
const blocks = (page) =>
  page.evaluate(() => {
    const h = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
    const lanes = [...document.querySelectorAll("[data-lane]")].map((l) => l.getBoundingClientRect());
    return { header: h("header"), songs: h("section[aria-label=Queue]"), lock: h("section[aria-label=Sync]"), overview: h("[data-overview]"), lane: Math.round(lanes[0]?.height ?? 0), lanes: Math.round(lanes.reduce((a, l) => a + l.height, 0)), send: h("footer") };
  });
const span = (page) => page.evaluate(() => document.querySelector("#timeline-lanes")?.getAttribute("data-span"));
const lock = (page) => text(page, "section[aria-label=Sync]");
const dragName = (page) => page.getByRole("button", { name: /^Drag to Live/ }).getAttribute("aria-label");
const waitDrag = (page, words) => page.waitForFunction((w) => [...document.querySelectorAll("footer button")].some((b) => b.getAttribute("aria-label") === `Drag to Live: ${w}`), words);
const notice = (page) => text(page, "[role=status][aria-live]");
const chosen = (page, role, name) => page.getByRole(role, { name }).getAttribute(role === "radio" ? "aria-checked" : "aria-pressed");
{
  const page = await open("ready");
  await waitDrag(page, "4 WAV · 16 BARS");
  const header = await text(page, "header");
  check("ready: Live is there, at 39.2.3", /LIVE 39\.2\.3/.test(header), header);
  check("ready: the lock row reads LOCKED, TEMPO 123.62 to 124.00 and KEY A MIN to C MIN, +3 st", /LOCKED GRID ±0\.\d ms/.test(await lock(page)) && /123\.62/.test(await lock(page)) && /124\.00/.test(await lock(page)) && /A MIN/.test(await lock(page)) && /C MIN/.test(await lock(page)) && /\+3 st/.test(await lock(page)), await lock(page));
  check("ready: the stems play, LOOP is on bars 33–48, FOLLOW LIVE is on", (await byName(page, "button", "Stop stems").count()) === 1 && (await chosen(page, "button", "Loop 33–48 · 16 bars")) === "true" && (await chosen(page, "button", "Follow Live's play and stop")) === "true");
  check("ready: the loop is what goes", (await chosen(page, "radio", "Loop, bars 33–48")) === "true" && (await page.getByRole("button", { name: "Send to Live: 5 TRACKS · BARS 33–48 · ARRANGEMENT · BAR 1" }).count()) === 1);
  const head = await playheadAt(page);
  check("ready: the playhead is at song beat 153.6, 43.3 % into the view of bars 29-52", head !== null && Math.abs(head - 43.3) < 0.6, String(head));
  check("ready: the loop has a solid handle at each edge on the ruler", (await page.locator("[data-loop-handle]").count()) === 2);
  const b = await blocks(page);
  report.blocks = b;
  check("ready: the lanes take more than half the window, about 129 px each; the send row under 60", b.lanes > 440 && b.lane >= 124 && b.lane <= 136 && b.send <= 60, JSON.stringify(b));
  // Amber: the mark, the playhead over the lanes and on the overview, SEND's name, its spine, SEND TO LIVE.
  await shoot(page, "01-ready", { expectAmber: 6 });
  const loop = page.getByRole("button", { name: /^Loop 33–48/ });
  await loop.click();
  const before = await loop.getAttribute("aria-pressed");
  await page.keyboard.press("Space");
  check("Space after a click does not press the control again (Live keeps it)", (await loop.getAttribute("aria-pressed")) === before && (await page.evaluate(() => document.activeElement === document.body)));
  await page.close();
}

const SCENE_SHOTS = [
  ["02-first-run", "first-run", async (page) => check("first-run: one way in, the link", (await page.getByRole("button", { name: "Paste a YouTube link" }).count()) === 1 && /NO SONG/.test(await text(page, "footer")))],
  ["03-processing", "processing", async (page) => check("processing: each song on its way says its stage", /DOWNLOAD/.test(await text(page, "ul[aria-label=Jobs]")) && /MODEL 577 \/ 913 MB/.test(await text(page, "ul[aria-label=Jobs]")) && /ANALYZE/.test(await text(page, "ul[aria-label=Jobs]")) && /QUEUED #2/.test(await text(page, "ul[aria-label=Jobs]")))],
  ["04-failed", "failed", async (page) => check("failed: four songs to retry", (await page.getByRole("button", { name: /^Retry / }).count()) === 4)],
  [
    "05-six-stems",
    "six-stems",
    async (page) => {
      const b = await blocks(page);
      check("six-stems: six lanes of about 85 px, GUITAR stays: DRAG 5 WAV, 6 TRACKS with the full mix", (await page.locator("[data-lane]").count()) === 6 && b.lane >= 80 && b.lane <= 90 && /5 WAV · \d+ BARS/.test(await dragName(page)) && (await page.getByRole("button", { name: /^Send to Live: 6 TRACKS/ }).count()) === 1, JSON.stringify(b));
    },
  ],
  [
    "06-bridge-missing",
    "bridge-missing",
    async (page) => {
      check("bridge-missing: the stems play in the key picked by hand", (await chosen(page, "radio", "Your key, D MIN: change")) === "true" && /D MIN/.test(await lock(page)));
      check("bridge-missing: SEND's button is the way to put the bridge right", (await page.getByRole("button", { name: "Send to Live needs the bridge: connect bridge" }).isEnabled()) && /CONNECT BRIDGE/.test(await text(page, "footer")));
    },
  ],
  ["07-low-confidence", "low-confidence", async (page) => check("low-confidence: LOW 0.68 beside the key", /LOW 0\.68/.test(await lock(page)))],
  [
    "08-free-tempo",
    "free-tempo",
    async (page) => {
      check("free-tempo: the overview marks both FREE stretches", (await page.locator("[data-free-bars]").count()) === 2);
      const start = await page.evaluate(() => document.querySelector("[data-timeline-surface]")?.getAttribute("data-start"));
      check("free-tempo: the song opens on 32 bars from bar 22, the first after the FREE intro", (await span(page)) === "32 bars" && start === "84", `${await span(page)} from beat ${start}`);
    },
  ],
  ["09-stopped", "stopped", async (page) => check("stopped: PLAY", (await byName(page, "button", "Play stems in sync with Live").count()) === 1)],
];

// --- what a producer reaches from a scene ---------------------------------------------------------
/** The lanes' box, for mouse gestures on the timeline. */
const lanesBox = async (page) => ({ box: await page.locator("[data-timeline-surface]").boundingBox() });
/** A drag on a lane between two beats of the view of bars 29 to 52. */
const drawLoop = async (page, ...beats) => {
  const { box } = await lanesBox(page);
  const x = (beat) => box.x + ((beat - 112) / 96) * box.width;
  await page.mouse.move(x(beats[0]), box.y + 120);
  await page.mouse.down();
  for (const beat of beats.slice(1)) await page.mouse.move(x(beat), box.y + 120);
  await page.mouse.up();
};
const dialogWords = async (page) => {
  await page.locator("[role=dialog]").waitFor({ state: "visible" });
  // textContent: innerText leaves out what is still fading in.
  return page.evaluate(() => document.querySelector("[role=dialog]")?.textContent.replace(/\s+/g, " ") ?? "");
};
const popover = { keepFocus: true };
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
      await page.getByText("NOT SENT").waitFor();
      check("send-error: the error and its fix show", /Arrangement Record is on.*Turn Arrangement Record off/.test(await notice(page)), await notice(page));
    },
  ],
  [
    "12-sent-song",
    "ready",
    async (page) => {
      await byName(page, "radio", "SONG").click();
      check("the song goes: DRAG 4 WAV · 192 BARS", (await dragName(page)) === "Drag to Live: 4 WAV · 192 BARS");
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.getByText("SENT", { exact: true }).waitFor();
      check("sent: 5 tracks (4 stems and the full mix), song bar 1 at Live bar 2 after the pickup bar", /5 tracks, 5 clips · song bar 1 at Live bar 2, after its pickup/.test(await notice(page)), await notice(page));
    },
  ],
  [
    "13-sent-loop",
    "ready",
    async (page) => {
      await waitDrag(page, "4 WAV · 16 BARS");
      await page.getByRole("button", { name: /^Send to Live/ }).click();
      await page.getByText("SENT", { exact: true }).waitFor();
      check("sent-loop: 5 tracks, 5 clips · bars 33–48 at Live bar 1", /5 tracks, 5 clips · bars 33–48 at Live bar 1/.test(await notice(page)), await notice(page));
    },
  ],
  [
    "14-song-key",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Song key/ }).click();
      const words = await dialogWords(page);
      const keys = await page.locator("[role=dialog] button[aria-pressed]").count();
      check("the song's key: what was found, the second opinion, each stem's vote and the 24 keys", /Found A MIN, maybe C MAJ/.test(words) && /HIGH 0\.93/.test(words) && keys === 24, `${keys} keys | ${words.slice(0, 160)}`);
    },
    popover,
  ],
  [
    "15-grid-check",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: /^Grid check/ }).click();
      const words = await dialogWords(page);
      check("the grid check: the worst bar before and after the lock, the song's tempo, the confidence", /Worst bar, 64/.test(words) && /LOCKED/.test(words) && /tempo, bar by bar/.test(words) && /GRID CONFIDENCE/.test(words), words.slice(0, 160));
    },
    popover,
  ],
  [
    "16-bridge-help",
    "bridge-missing",
    async (page) => {
      await page.getByRole("button", { name: /^Bridge:/ }).click();
      const words = await dialogWords(page);
      check("bridge-missing: the bridge's help says the fix", /Control Surface/.test(words), words.slice(0, 160));
    },
    popover,
  ],
  [
    "17-pick-key",
    "ready",
    async (page) => {
      await page.getByRole("radio", { name: "Pick the key to play in" }).click();
      check("PICK: 24 keys to play in", (await page.locator("[role=dialog] button[aria-pressed]").count()) === 24);
    },
    popover,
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
    "35-long-playlist",
    "first-run",
    async (page) => {
      await page.getByRole("textbox", { name: "LINKS" }).fill("https://www.youtube.com/playlist?list=PLlong_00120");
      await page.keyboard.press("Enter");
      await page.getByText("Only the playlist's first 50 songs were added: 70 stay out.").waitFor();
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
      await page.waitForFunction(() => document.querySelector("#timeline-lanes")?.getAttribute("data-span") === "2 bars");
      const ruler = await text(page, "[data-timeline-surface]");
      check("zoomed in to 2 bars around bar 41: bars 40 and 41 numbered", /40/.test(ruler) && /41/.test(ruler), ruler);
    },
  ],
  [
    "20-whole-song",
    "ready",
    async (page) => {
      await page.getByRole("button", { name: "Fit the whole song" }).click();
      await page.waitForFunction(() => document.querySelector("#timeline-lanes")?.getAttribute("data-span") === "193 bars");
      check("FIT: the whole song on screen, the ruler numbered every 16 bars", /113/.test(await text(page, "[data-timeline-surface]")));
    },
  ],
  [
    "21-loop-drawn",
    "stopped",
    async (page) => {
      // From inside bar 41 to inside bar 44: a new loop of bars 41 to 44. (On the ruler, a press inside the loop there would move it.)
      await drawLoop(page, 161, 164, 168, 172, 174.5);
      await waitDrag(page, "4 WAV · 4 BARS");
      check("a loop drawn on a lane: bars 41 to 44, LOOP on, and it is what goes", (await chosen(page, "button", "Loop 41–44 · 4 bars")) === "true" && (await chosen(page, "radio", "Loop, bars 41–44")) === "true");
    },
  ],
  [
    "22-free-tempo-whole",
    "free-tempo",
    async (page) => {
      await page.getByRole("button", { name: "Fit the whole song" }).click();
      await page.waitForFunction(() => document.querySelector("#timeline-lanes")?.getAttribute("data-span") === "221 bars");
      check("free-tempo at FIT: the FREE bars hatched on the ruler too", (await page.locator("[data-free-ruler]").count()) === 2 && (await page.locator("[data-free-bars]").count()) === 2);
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
  [
    "23-follow-off",
    "stopped",
    async (page) => {
      const follow = byName(page, "button", "Follow Live's play and stop");
      await follow.click();
      check("follow-off: FOLLOW LIVE is off", (await follow.getAttribute("aria-pressed")) === "false");
    },
  ],
  [
    "24-wheel-zoom",
    "ready",
    async (page) => {
      // Three notches of the plain wheel up over bar 41 (Chromium sends 100 px a notch; the harness doubles it for the device scale): ×0.8 each.
      const { box } = await lanesBox(page);
      await page.mouse.move(box.x + ((160 - 112) / 96) * box.width, box.y + 120);
      for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -200);
      await page.waitForFunction(() => document.querySelector("#timeline-lanes")?.getAttribute("data-view") !== "112,96");
      const view = (await page.evaluate(() => document.querySelector("#timeline-lanes")?.getAttribute("data-view"))).split(",").map(Number);
      check("wheel-zoom: three plain wheel notches zoom in ×0.8 each around bar 41", Math.abs(view[1] - 96 * 0.8 ** 3) < 1e-6 && Math.abs(view[0] + ((160 - 112) / 96) * view[1] - 160) < 1e-6, view.join(","));
    },
  ],
  [
    "25-no-loop",
    "loop-gone",
    async (page) => {
      const loop = byName(page, "radio", "Loop");
      check("no loop drawn: LOOP cannot go and says why; the song goes", (await loop.isDisabled()) && (await loop.getAttribute("title")) === "Draw a loop on the lanes first" && (await dragName(page)) === "Drag to Live: 4 WAV · 192 BARS");
    },
  ],
  [
    "26-songs",
    "low-confidence",
    async (page) => {
      await byName(page, "button", "All songs").click();
      const words = await dialogWords(page);
      check("SONGS: the songs on this computer under what is on its way", (await page.locator("[role=dialog] [data-song]").count()) === 2 && /Body Language/.test(words), words);
      check("SONGS: why a song failed, uncut", /Age-restricted/.test(words) && !/This video is/.test(words), words);
    },
    popover,
  ],
  [
    "27-mix",
    "six-stems",
    async (page) => {
      await byName(page, "button", "Mute DRUMS").click();
      await byName(page, "button", "Mute OTHER").click();
      await byName(page, "button", "Send BASS").click();
      check("muted lanes go grey, a stem that stays is hollow", (await chosen(page, "button", "Mute DRUMS")) === "true" && (await chosen(page, "button", "Send BASS")) === "false");
    },
  ],
  [
    "28-solo",
    "ready",
    async (page) => {
      await byName(page, "button", "Solo VOCALS").click();
    },
  ],
  [
    "29-sets-live",
    "ready",
    async (page) => {
      await page.getByRole("radio", { name: "The song's tempo, 123.62" }).click();
      check("TEMPO SONG: heard at Live's until sent, and SEND says it sets Live's", /PLAYS AT 124\.00 UNTIL SENT/.test(await lock(page)) && /SETS LIVE TO 123\.62/.test(await text(page, "footer")));
    },
  ],
  [
    "30-session",
    "ready",
    async (page) => {
      await byName(page, "radio", "SESSION").click();
      check("SESSION: where it starts and the locators are the Arrangement's", (await byName(page, "radio", "BAR 1").isDisabled()) && (await page.getByRole("button", { name: /^Send to Live: 5 TRACKS · BARS 33–48 · SESSION · NEW SCENE/ }).count()) === 1);
    },
  ],
  [
    "31-focus",
    "ready",
    async (page) => {
      await byName(page, "button", "Double tempo").focus();
      await page.keyboard.press("Tab");
    },
    popover,
  ],
  [
    "32-many-songs",
    "ready",
    async (page) => {
      const field = page.getByRole("textbox", { name: "LINKS" });
      await field.fill(Array.from({ length: 9 }, (_, i) => `https://youtu.be/abcdefghi${i}0`).join(" "));
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll("ul[aria-label=Jobs] > li").length === 13);
      const seen = () =>
        page.evaluate(() => {
          const row = document.querySelector("ul[aria-label=Jobs]").getBoundingClientRect();
          const cell = document.querySelector("[data-chosen=true]").getBoundingClientRect();
          return cell.left >= row.left - 0.5 && cell.right <= row.right + 0.5 && document.elementFromPoint(cell.left + 40, cell.top + 20)?.closest("[data-chosen=true]") !== null;
        });
      const before = await seen();
      await page.evaluate(() => (document.querySelector("ul[aria-label=Jobs]").scrollLeft = 9999));
      check("many songs: the one on screen stays in the row wherever it scrolls", before && (await seen()));
      await page.evaluate(() => (document.querySelector("ul[aria-label=Jobs]").scrollLeft = 0));
    },
  ],
  [
    "33-render-failed",
    "render-failed",
    async (page) => {
      await page.getByText("NOT RENDERED").waitFor();
      check("render-failed: why and what to do, and a way to try again", /No space left on the disk\. Free some space/.test(await notice(page)) && (await page.getByRole("button", { name: "Render again" }).isEnabled()), await notice(page));
    },
  ],
  [
    "34-engine-off",
    "engine-off",
    async (page) => {
      await page.getByRole("button", { name: /ENGINE OFF/ }).first().click();
      check("engine-off: the popover says the fix", /open it again/.test(await dialogWords(page)));
      check("engine-off: + is not the next step", (await byName(page, "button", "Add the links").evaluate((b) => getComputedStyle(b).backgroundImage)) === "none");
    },
    popover,
  ],
];
// Each shot has a page of its own, so a few go at once; one that breaks fails its own check and the rest go on.
const queue = [...SCENE_SHOTS, ...STEPS];
await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, scene, act, opts] = next;
      let page = null;
      try {
        page = await open(scene);
        await act(page);
        await shoot(page, name, opts);
      } catch (e) {
        check(`${name}: reached`, false, String(e).split("\n")[0]);
      }
      await page?.close();
    }
  }),
);
report.shots.sort((a, b) => a.name.localeCompare(b.name));

check("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));

await writeFile(`${outDir}report.json`, JSON.stringify(report, null, 2));
await browser.close();
await server.close();

const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed, ${report.shots.length} shots in ${outDir}`);
process.exit(failed.length ? 1 : 0);
