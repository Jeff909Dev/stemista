/**
 * What e2e-plugin.mjs runs in the page, after chain-kit.mjs's testKit (`t`): the screen driven as a
 * producer drives it, against the real engine (fake provider) and the real bridge on the fake Live,
 * through the real plugin (or, in the dry run, the plugin played by the mock in Node). Each check
 * names its step, 1 to 12; step 7's last word and step 12's pictures are judged in Node. Zoom and loops
 * (8 to 11) are driven with events made in the page (WheelEvent, PointerEvent, WebKit's GestureEvent
 * where it can be made), never the Mac's mouse. Sent as source text: no imports, no closures.
 *
 * `config`: { link, strictArm } (strictArm: the plugin says "armed" until audio blocks take the start,
 * which only the real plugin does).
 */
export async function chainSteps(t, config) {
  const rows = () => [...document.querySelectorAll("ul[aria-label=Jobs] > li")];
  const readyRow = () => [...document.querySelectorAll("ul[aria-label=Jobs] button[aria-pressed]")][0] ?? null;
  /** The stems that sounded in the ticks of the last `ms`. */
  const sounding = (ms) => {
    const since = performance.now() - ms;
    const out = new Set();
    for (const tick of t.ticks) if (tick.at >= since) for (const stem of Object.keys(tick.levels ?? {})) out.add(stem);
    return [...out].sort();
  };

  await t.wait(() => document.querySelector("[data-plugin]") && document.querySelector("header"), "the screen", 30_000);
  await document.fonts.ready;

  // --- 1 -----------------------------------------------------------------------------------------
  t.step("1: the page loads and ui.ready answers with a PluginState");
  const before = t.states.length;
  const ready = await t.command({ type: "ui.ready" });
  await t.soon(() => t.states.length > before, 5000);
  const state = t.states.at(-1) ?? {};
  t.report.facts.firstState = state;
  t.check(1, "ui.ready answers ok", ready?.ok === true, JSON.stringify(ready));
  t.check(1, "st_state after it: a whole PluginState that names the build", typeof state.build === "string" && /\(\d+\)/.test(state.build) && "engineStarting" in state && "player" in state && "savedUi" in state, JSON.stringify(state));
  t.check(1, "the page talks to the plugin's C++ (data-plugin=juce)", document.querySelector("[data-plugin]")?.getAttribute("data-plugin") === "juce", document.querySelector("[data-plugin]")?.getAttribute("data-plugin"));
  await t.soon(() => t.ticks.length > 3, 3000);
  t.check(1, "st_transport ticks arrive", t.ticks.length > 3, `${t.ticks.length} ticks`);
  const faces = [...document.fonts].map((f) => `${f.family.replace(/"/g, "")}:${f.status}`);
  t.report.facts.fonts = faces;
  t.check(1, "Geist and Geist Mono load from the bundle", faces.includes("Geist:loaded") && faces.includes("Geist Mono:loaded"), faces.join(", "));
  t.check(1, "the header shows STEMISTA", /STEMISTA/.test(t.text("header")), t.text("header"));

  // --- 2 -----------------------------------------------------------------------------------------
  t.step("2: /health shows the bridge connected, and Live's key reaches the screen");
  const health = await t.command({ type: "engine", method: "GET", path: "/health" }, 90_000);
  t.report.facts.health = health;
  t.check(2, "GET /health through st_command: 200 from the engine the plugin started", health?.ok === true && health.status === 200 && health.json?.ok === true, JSON.stringify(health).slice(0, 300));
  t.check(2, "the bridge is connected (StemistaBridge in the fake Live 12.3.2)", health?.json?.bridge?.status === "connected" && health.json.bridge.live === "12.3.2", JSON.stringify(health?.json?.bridge));
  const live = await t.command({ type: "engine", method: "GET", path: "/live" });
  t.report.facts.live = live?.json;
  t.check(2, "GET /live: 122 BPM, Scale on in A minor", live?.json?.connected === true && live.json.tempo === 122 && live.json.key?.root === 9 && live.json.key?.mode === "minor" && live.json.scaleMode === true, JSON.stringify(live?.json));
  // The header shows Live is there and where it is; its version, tempo and key are in that button's tooltip.
  const liveTitle = () => document.querySelector("header [aria-label^='Bridge:']")?.getAttribute("title") ?? "";
  const headerOk = await t.soon(() => /Connected to Live 12\.3\.2/.test(liveTitle()) && /A MIN/.test(liveTitle()), 20_000);
  t.check(2, "the header: connected to Live 12.3.2, in A MIN", headerOk, `${liveTitle()} | ${t.text("header")}`);
  const keyLock = await t.soon(() => document.querySelector("[role=radio][aria-label=\"Live's key, A MIN\"]")?.getAttribute("aria-checked") === "true", 5000);
  t.check(2, "the key row aims at Live's key: LIVE KEY, A MIN", keyLock, t.text("section[aria-label=Sync]").slice(0, 200));

  // --- 3 -----------------------------------------------------------------------------------------
  t.step("3: a link pasted and +: the job reaches READY");
  const input = t.must(document.getElementById("yt-links"), "the LINKS field");
  input.focus();
  t.fill(input, config.link);
  t.click(t.button("Add the links"));
  await t.wait(() => rows().length > 0, "a row in the queue", 20_000);
  const words = [];
  const watch = setInterval(() => {
    const word = rows()[0]?.innerText.replace(/\s+/g, " ").trim() ?? "";
    if (words.at(-1) !== word) words.push(word);
  }, 100);
  const readyOk = await t.soon(() => readyRow() !== null, 240_000);
  clearInterval(watch);
  t.report.facts.queueWords = words;
  t.check(3, "the LINKS field empties once the engine took the link", input.value === "", input.value);
  t.check(3, "the job reached READY in the queue", readyOk, words.slice(-3).join(" | "));
  t.check(3, "on the way it showed its stages", words.some((w) => /DOWNLOAD/.test(w) || /QUEUED/.test(w)) || words.length > 1, words.slice(0, 4).join(" | "));
  if (!readyOk) return;

  // --- 4 -----------------------------------------------------------------------------------------
  t.step("4: the song selected renders, and stems.load reaches the player");
  const row = readyRow();
  if (row.getAttribute("aria-pressed") !== "true") t.click(row);
  const loaded = await t.soon(() => {
    const p = t.player();
    return p && p.stems.length === 4 && !p.loading && !p.error;
  }, 180_000);
  const player = t.player();
  t.report.facts.player = player;
  t.check(4, "PlayerState: the render's 4 stems, read, no error", loaded && JSON.stringify(player.stems) === JSON.stringify(["vocals", "drums", "bass", "other"]), JSON.stringify(player));
  t.check(4, "the render the player holds is a real one (an id, a tempo, a bar-line first beat)", !!player?.renderId && player.bpm > 40 && player.firstBeat <= 0 && player.firstBeat % 4 === 0, JSON.stringify({ renderId: player?.renderId, bpm: player?.bpm, firstBeat: player?.firstBeat }));
  const title = [...document.querySelectorAll("main h2")].map((h) => h.textContent ?? "").find((s) => /^Fake Groove/.test(s)) ?? t.text("main h2");
  const lanes = [...document.querySelectorAll("[data-lane] canvas")].filter((c) => c.width > 100 && c.height > 20);
  t.check(4, "the song is on screen, a canvas a lane for its four stems", /^Fake Groove/.test(title) && lanes.length === 4, `${title} | ${lanes.length} canvases`);
  t.check(4, "the stems panel says STOPPED, PLAY is on", /STOPPED/.test(t.text("section[aria-label=Stems]")) && !t.button("Play stems in sync with Live").disabled);
  t.report.facts.dragItemsShown = player?.stems;
  await t.shoot("e2e-01-loaded");

  // --- 5 -----------------------------------------------------------------------------------------
  t.step("5: PLAY with LAUNCH BAR: armed, then playing on the plugin's own clock");
  t.click(t.button("BAR"));
  const statuses = [];
  const watchStatus = setInterval(() => {
    const s = t.player()?.status;
    if (s && statuses.at(-1) !== s) statuses.push(s);
  }, 20);
  t.click(t.button("Play stems in sync with Live"));
  await t.soon(() => statuses.includes("armed") || statuses.includes("playing"), 5000);
  const audio = t.audio(16);
  const playing = await t.soon(() => t.player()?.status === "playing" && t.tick()?.songBeat != null, 8000);
  const first = t.tick();
  await t.sleep(1500);
  const later = t.tick();
  clearInterval(watchStatus);
  t.report.facts.statuses = statuses;
  t.report.facts.clock = { first, later };
  t.check(5, config.strictArm ? "st_state: armed first, then playing" : "st_state: playing (the mock arms and starts on the same tick)", config.strictArm ? statuses.indexOf("armed") >= 0 && statuses.indexOf("armed") < statuses.indexOf("playing") : playing, statuses.join(" → "));
  t.check(5, "on the plugin's own clock (st_transport source internal: no host in the Standalone)", later?.source === "internal", later?.source);
  const advanced = later && first ? later.songBeat - first.songBeat : 0;
  const expected = first ? (first.bpm * (later.at - first.at)) / 60_000 : 0;
  t.check(5, "st_transport.songBeat advances at the clock's tempo", playing && advanced > 0.5 && Math.abs(advanced - expected) < 1, `${advanced.toFixed(2)} beats in ${((later?.at ?? 0) - (first?.at ?? 0)).toFixed(0)} ms at ${first?.bpm} BPM (expected ${expected.toFixed(2)})`);
  t.check(5, "the stems panel says IN SYNC, PLAY became STOP", /IN SYNC/.test(t.text("section[aria-label=Stems]")) && !!t.find("button", "Stop stems"), t.text("section[aria-label=Stems]").slice(0, 60));
  await t.shoot("e2e-02-playing");

  // --- 6 -----------------------------------------------------------------------------------------
  t.step("6: mute and solo change the levels in st_transport");
  await t.sleep(900);
  const all = sounding(800);
  t.check(6, "playing: drums, bass and other meter (vocals sing only in some bars)", ["bass", "drums", "other"].every((s) => all.includes(s)), all.join(", "));
  t.click(t.button("Mute DRUMS"));
  await t.sleep(900);
  const muted = sounding(600);
  t.check(6, "Mute DRUMS: drums leaves the levels, bass and other stay", !muted.includes("drums") && muted.includes("bass") && muted.includes("other"), muted.join(", "));
  t.click(t.button("Solo BASS"));
  await t.sleep(900);
  const solo = sounding(600);
  t.check(6, "Solo BASS: only bass meters", solo.length === 1 && solo[0] === "bass", solo.join(", "));
  t.report.facts.levels = { all, muted, solo, mix: t.player()?.mix };
  t.check(6, "PlayerState.mix says it: drums muted, bass soloed", t.player()?.mix?.drums?.mute === true && t.player()?.mix?.bass?.solo === true, JSON.stringify(t.player()?.mix));
  t.click(t.button("Solo BASS"));
  t.click(t.button("Mute DRUMS"));
  await t.sleep(900);
  const back = sounding(600);
  t.check(6, "unmuted and unsoloed: drums, bass and other meter again", ["bass", "drums", "other"].every((s) => back.includes(s)), back.join(", "));
  t.click(t.button("Stop stems"));
  await audio.catch(() => {});

  // --- 7 -----------------------------------------------------------------------------------------
  t.step("7: SEND TO LIVE");
  const send = t.find("button", /^Send to Live/);
  t.check(7, "SEND TO LIVE is on: 5 TRACKS (4 stems and the full mix) · ARRANGEMENT · BAR 1", !!send && !send.disabled && /5 TRACKS · ARRANGEMENT · BAR 1/.test(send.getAttribute("aria-label") ?? ""), send?.getAttribute("aria-label"));
  if (send && !send.disabled) {
    t.click(send);
    const sent = await t.soon(() => /\bSENT\b/.test(t.text("[role=status][aria-live]")), 180_000);
    const words7 = t.text("[role=status][aria-live]");
    t.report.facts.sendWords = words7;
    t.check(7, "the page says what it made: 5 tracks, 5 clips, the song's bar 1 on a bar of Live", sent && !/NOT SENT/.test(words7) && /5 tracks, 5 clips · song bar 1 at Live bar \d+/.test(words7), words7);
    await t.shoot("e2e-03-sent");
  }

  // --- 8 -----------------------------------------------------------------------------------------
  t.step("8: ⌘-wheel and a pinch over the lanes zoom around the pointer");
  const grid = t.must(document.getElementById("timeline-lanes"), "the lanes' grid");
  const surface = t.must(document.querySelector("[data-timeline-surface]"), "the timeline surface");
  const lane = t.must(document.querySelector("[data-lane]"), "a lane");
  const viewNow = () => {
    const [startBeat, beats] = (grid.getAttribute("data-view") ?? "").split(",").map(Number);
    return { startBeat, beats };
  };
  const box = () => surface.getBoundingClientRect();
  // Whole pixels: a MouseEvent's clientX is a whole number in WebKit and Chromium alike.
  const xAt = (beat, v = viewNow()) => Math.round(box().left + ((beat - v.startBeat) / v.beats) * box().width);
  const beatAt = (x, v = viewNow()) => v.startBeat + ((x - box().left) / box().width) * v.beats;
  const laneY = () => Math.round(lane.getBoundingClientRect().top + lane.getBoundingClientRect().height / 2);
  const rulerY = () => Math.round(box().top + 10);
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  const fmt = (v) => `${v.startBeat.toFixed(3)} + ${v.beats.toFixed(3)} beats`;
  const at = (x, y) => document.elementFromPoint(x, y) ?? surface;
  /** A wheel as the engine would send it, where the pointer is: false when the page took it (preventDefault). */
  const wheel = (x, y, init) => at(x, y).dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: x, clientY: y, ...init }));
  const pointer = (type, x, y, buttons) =>
    at(x, y).dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons }));
  /** A pinch event: WebKit's own GestureEvent when the page can make one, else an Event with a scale (Chromium has neither). */
  const pinch = (type, scale, x, y) => {
    let e = null;
    let how = "Event + scale";
    const Gesture = window.GestureEvent;
    if (typeof Gesture === "function") {
      try {
        const g = new Gesture(type, { bubbles: true, cancelable: true, scale, rotation: 0, clientX: x, clientY: y });
        if (g.scale === scale) [e, how] = [g, "new GestureEvent"];
      } catch {
        // Not constructible here: the next way.
      }
      if (!e)
        try {
          const g = document.createEvent("GestureEvent");
          g.initGestureEvent?.(type, true, true, window, 0, x, y, x, y, false, false, false, false, null, scale, 0);
          if (g.scale === scale) [e, how] = [g, "initGestureEvent"];
        } catch {
          // Neither: an Event with a scale.
        }
    }
    if (!e) {
      e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "scale", { value: scale });
    }
    return { taken: !at(x, y).dispatchEvent(e), how };
  };

  const engineFacts = {
    gestureEvent: typeof window.GestureEvent,
    ongesturechange: "ongesturechange" in window,
    pointerEvent: typeof PointerEvent,
    devicePixelRatio: window.devicePixelRatio,
  };
  const canvases = [...document.querySelectorAll("[data-lane] canvas, [data-overview] canvas")].map((c) => ({ css: Math.round(c.getBoundingClientRect().width), px: c.width }));
  engineFacts.canvases = canvases;
  t.check(8, `the lanes' canvases are drawn at the screen's pixel density (devicePixelRatio ${window.devicePixelRatio})`, canvases.length >= 5 && canvases.every((c) => Math.abs(c.px - c.css * window.devicePixelRatio) <= 2), JSON.stringify(canvases));

  const v0 = viewNow();
  const x = Math.round(box().left + box().width * 0.25);
  const y = laneY();
  const anchor = beatAt(x, v0);
  // ⌘ and a wheel up of 100 px: the span halves (e^-1, held at ×½), the beat under the pointer stays.
  const took1 = !wheel(x, y, { deltaY: -100, deltaMode: 0, metaKey: true });
  await t.frames(2);
  const v1 = viewNow();
  t.check(8, `⌘-wheel 100 px up: the span halves around the pointer (${fmt(v0)} → ${fmt(v1)})`, took1 && near(v1.beats, v0.beats / 2, 1e-6) && near(beatAt(x, v1), anchor, 0.01), `taken ${took1}, beat under the pointer ${beatAt(x, v1).toFixed(3)} (was ${anchor.toFixed(3)})`);
  // ⌘ and 3 lines down (deltaMode 1): 48 px, the span × e^0.48.
  const took2 = !wheel(x, y, { deltaY: 3, deltaMode: 1, ctrlKey: true });
  await t.frames(2);
  const v2 = viewNow();
  t.check(8, `Ctrl-wheel 3 lines down (deltaMode 1 = 48 px): the span × e^0.48 = ${Math.exp(0.48).toFixed(3)} (${fmt(v1)} → ${fmt(v2)})`, took2 && near(v2.beats, v1.beats * Math.exp(0.48), 1e-6) && near(beatAt(x, v2), anchor, 0.01), `taken ${took2}, ratio ${(v2.beats / v1.beats).toFixed(4)}`);
  // A pinch: the pointer moves there, then gesturestart, gesturechange 2 (×½) and 1.6 (×1.25), gestureend.
  pointer("pointermove", x, y, 0);
  const g0 = pinch("gesturestart", 1, x, y);
  const g1 = pinch("gesturechange", 2, x, y);
  await t.frames(2);
  const v3 = viewNow();
  const g2 = pinch("gesturechange", 1.6, x, y);
  await t.frames(2);
  const v4 = viewNow();
  const g3 = pinch("gestureend", 1.6, x, y);
  engineFacts.pinchEvent = g1.how;
  t.check(8, `gesturechange scale 1 → 2: the span halves around the pointer (${fmt(v2)} → ${fmt(v3)}; ${g1.how})`, g0.taken && g1.taken && near(v3.beats, v2.beats / 2, 1e-6) && near(beatAt(x, v3), anchor, 0.01), `taken ${g0.taken}/${g1.taken}, beat under the pointer ${beatAt(x, v3).toFixed(3)}`);
  t.check(8, `gesturechange 2 → 1.6: the span × 1.25 (${fmt(v3)} → ${fmt(v4)}), gestureend taken`, g2.taken && g3.taken && near(v4.beats, v3.beats * 1.25, 1e-6) && near(beatAt(x, v4), anchor, 0.01), `ratio ${(v4.beats / v3.beats).toFixed(4)}`);
  // The plain wheel, no key held: it zooms too, by e^(0.005 px) held at ×1.25 / ×0.8 an event.
  const took5 = !wheel(x, y, { deltaY: 100, deltaMode: 0 });
  await t.frames(2);
  const v5 = viewNow();
  t.check(8, `plain wheel 100 px down (a mouse notch): the span × 1.25, one step out (${fmt(v4)} → ${fmt(v5)})`, took5 && near(v5.beats, v4.beats * 1.25, 1e-6) && near(beatAt(x, v5), anchor, 0.01), `taken ${took5}, ratio ${(v5.beats / v4.beats).toFixed(4)}`);
  const took6 = !wheel(x, y, { deltaY: -20, deltaMode: 0 });
  await t.frames(2);
  const v6 = viewNow();
  t.check(8, `plain wheel 20 px up (a trackpad's step): the span × e^-0.1 = ${Math.exp(-0.1).toFixed(3)} (${fmt(v5)} → ${fmt(v6)})`, took6 && near(v6.beats, v5.beats * Math.exp(-0.1), 1e-6) && near(beatAt(x, v6), anchor, 0.01), `taken ${took6}, ratio ${(v6.beats / v5.beats).toFixed(4)}`);
  t.check(8, "the lanes' span follows", !["", "32 bars"].includes(grid.getAttribute("data-span") ?? ""), grid.getAttribute("data-span"));
  t.report.facts.engine = engineFacts;
  t.report.facts.zoom = { v0, v1, v2, v3, v4, v5, v6, anchor };
  await t.shoot("e2e-05-zoomed");

  // --- 9 -----------------------------------------------------------------------------------------
  t.step("9: a drag on the ruler draws a loop, and the plugin's player holds it");
  t.click(t.button("Fit the whole song"));
  t.click(t.button("Zoom in"));
  await t.frames(2);
  const v = viewNow();
  const b0 = Math.ceil(v.startBeat / 4) * 4 + 4;
  t.check(9, `a view to draw in: ${fmt(v)}, no loop yet`, v.beats > 32 && b0 + 40 < v.startBeat + v.beats && surface.getAttribute("data-loop") === "", `${fmt(v)} | loop ${surface.getAttribute("data-loop")}`);
  // From the middle of bar b0 to the middle of the bar 6 bars later: bars b0 to b0+7.
  const drawn = { startBeat: b0, endBeat: b0 + 28 };
  const [dx0, dx1] = [xAt(b0 + 2), xAt(b0 + 26)];
  pointer("pointerdown", dx0, rulerY(), 1);
  pointer("pointermove", dx0 + 8, rulerY(), 1);
  pointer("pointermove", (dx0 + dx1) / 2, rulerY(), 1);
  pointer("pointermove", dx1, rulerY(), 1);
  pointer("pointerup", dx1, rulerY(), 0);
  const loopOf = () => t.player()?.loop ?? null;
  /** The songBeats the ticks carried since st_state first said "playing" after `from` (while armed a plugin may already count). */
  const playedSince = (from) => {
    const since = t.states.find((st) => st.at >= from && st.player?.status === "playing")?.at;
    return since === undefined ? [] : t.ticks.filter((k) => k.at >= since && k.songBeat != null).map((k) => k.songBeat);
  };
  const rawSince = (from) => t.ticks.filter((k) => k.at >= from && k.songBeat != null).slice(0, 4).map((k) => k.songBeat);
  const same = (a, b) => !!a && !!b && near(a.startBeat, b.startBeat, 1e-9) && near(a.endBeat, b.endBeat, 1e-9);
  const held = await t.soon(() => same(loopOf(), drawn), 5000);
  t.check(9, `the page's loop is the bars dragged over: ${drawn.startBeat} → ${drawn.endBeat}`, surface.getAttribute("data-loop") === `${drawn.startBeat},${drawn.endBeat}`, `data-loop ${surface.getAttribute("data-loop")} | ${t.text("[data-loop-readout]")}`);
  t.check(9, "LOOP is on", t.find("button", /^Loop /)?.getAttribute("aria-pressed") === "true");
  t.check(9, "PlayerState.loop is that region: stems.loop reached the plugin's StemPlayer", held, JSON.stringify(loopOf()));
  // What the engine does with setPointerCapture for a mouse that is not pressed (capturePointer copes either way).
  t.report.facts.engine.setPointerCaptureOfAPointerNotDown = (() => {
    try {
      surface.setPointerCapture(1);
      return surface.hasPointerCapture?.(1) ? "captured" : "no-op";
    } catch (e) {
      return `throws ${e?.name ?? e}`;
    }
  })();

  // --- 10 ----------------------------------------------------------------------------------------
  t.step("10: its end edge dragged on a lane resizes it; the player follows and loops in it");
  const resized = { startBeat: b0, endBeat: b0 + 8 };
  const ex = xAt(drawn.endBeat);
  pointer("pointerdown", ex, laneY(), 1);
  pointer("pointermove", ex - 10, laneY(), 1);
  pointer("pointermove", xAt(b0 + 8.3), laneY(), 1);
  pointer("pointerup", xAt(b0 + 8.3), laneY(), 0);
  const follows = await t.soon(() => same(loopOf(), resized), 5000);
  t.check(10, `the page's loop: ${resized.startBeat} → ${resized.endBeat} (2 bars)`, surface.getAttribute("data-loop") === `${resized.startBeat},${resized.endBeat}`, `data-loop ${surface.getAttribute("data-loop")} | ${t.text("[data-loop-readout]")}`);
  t.check(10, "PlayerState.loop follows", follows, JSON.stringify(loopOf()));
  // Played with LOOP on: from the loop's start, and the StemPlayer wraps inside it.
  const audio10 = t.audio(10);
  const from10 = performance.now();
  t.click(t.button("Play stems in sync with Live"));
  const playing10 = await t.soon(() => t.player()?.status === "playing" && t.tick()?.songBeat != null, 8000);
  await t.sleep(1800);
  await t.shoot("e2e-06-loop");
  await t.sleep(3800);
  const beats10 = playedSince(from10);
  const wraps = beats10.filter((b, i) => i > 0 && b < beats10[i - 1] - 4).length;
  t.report.facts.loopPlay = { first: beats10[0], min: Math.min(...beats10), max: Math.max(...beats10), wraps, ticks: beats10.length, firstTicksAtAll: rawSince(from10) };
  t.check(10, `played with LOOP on: from the loop's start ${b0}`, playing10 && beats10.length > 0 && beats10[0] >= b0 - 0.05 && beats10[0] < b0 + 1, `first songBeat ${beats10[0]?.toFixed(3)}`);
  t.check(10, `the StemPlayer loops inside ${b0} → ${b0 + 8}: songBeat never leaves it and wraps`, beats10.length > 20 && Math.min(...beats10) >= b0 - 0.05 && Math.max(...beats10) < b0 + 8 + 0.05 && wraps >= 1, `min ${Math.min(...beats10).toFixed(3)}, max ${Math.max(...beats10).toFixed(3)}, ${wraps} wraps in ${beats10.length} ticks`);
  t.click(t.button("Stop stems"));
  await t.soon(() => t.player()?.status === "stopped", 3000);
  await audio10.catch(() => {});

  // --- 11 ----------------------------------------------------------------------------------------
  t.step("11: with LOOP off, a click on a lane sets the start, and PLAY starts there");
  t.click(t.find("button", /^Loop /));
  const unlooped = await t.soon(() => t.player() && t.player().loop === null, 5000);
  t.check(11, "LOOP off: PlayerState.loop is null", unlooped, JSON.stringify(loopOf()));
  const cue = b0 + 12;
  const cx = xAt(b0 + 14.3);
  pointer("pointerdown", cx, laneY(), 1);
  pointer("pointermove", cx + 1, laneY(), 1);
  pointer("pointerup", cx + 1, laneY(), 0);
  await t.frames(2);
  t.check(11, `the click (1 px of travel) set the start on its bar: ${cue / 4 + 1}.1`, surface.getAttribute("data-start") === String(cue) && surface.getAttribute("data-loop") === `${resized.startBeat},${resized.endBeat}`, `start ${surface.getAttribute("data-start")} | loop kept ${surface.getAttribute("data-loop")}`);
  const audio11 = t.audio(6);
  const from11 = performance.now();
  t.click(t.button("Play stems in sync with Live"));
  const playing11 = await t.soon(() => t.player()?.status === "playing" && t.ticks.some((k) => k.at >= from11 && k.songBeat != null), 8000);
  await t.sleep(1500);
  const beats11 = playedSince(from11);
  t.report.facts.cuePlay = { cue, first: beats11[0], last: beats11.at(-1), ticks: beats11.length, firstTicksAtAll: rawSince(from11) };
  t.check(11, `PLAY started from it: the first songBeat ${beats11[0]?.toFixed(3)} is within a beat after ${cue}`, playing11 && beats11[0] >= cue - 0.05 && beats11[0] < cue + 1, JSON.stringify(t.report.facts.cuePlay));
  t.check(11, "and runs on from there", beats11.length > 10 && beats11.at(-1) > beats11[0] + 1, `${beats11[0]?.toFixed(2)} → ${beats11.at(-1)?.toFixed(2)}`);
  t.click(t.button("Stop stems"));
  await t.soon(() => t.player()?.status === "stopped", 3000);
  await audio11.catch(() => {});

  // --- 12: one more picture, the queue and the song at rest -------------------------------------------
  t.step("12: pictures of the real web view");
  await t.shoot("e2e-07-at-rest");
}
