// @vitest-environment jsdom
// The main flows on the real screen, driven as a producer would through Testing Library, with the
// mock plugin and mock engine behind it (no network, no window): add links, pick a song and get its
// render loaded, play with LAUNCH, mute and solo, send to Live, fix the key, and Space left to Live.

import type { Command } from "@shared/contract";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { AppView } from "./app";
import { createMockPlugin, type MockPlugin } from "./bridge/mock";
import type { SceneName } from "./bridge/mock/scenes";
import { FAST } from "./state/test-pace";
import { startApp, type App } from "./state/use-app";

beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {};
});

const running: { plugin: MockPlugin; app: App }[] = [];
afterEach(() => {
  cleanup();
  running.splice(0).forEach(({ plugin, app }) => {
    app.dispose();
    plugin.dispose();
  });
});

function show(scene: SceneName) {
  const plugin = createMockPlugin({ scene, latency: 0, tickMs: 0 });
  const app = startApp(plugin, FAST);
  running.push({ plugin, app });
  render(<AppView app={app} />);
  act(() => plugin.advance(0));
  const of = <T extends Command["type"]>(type: T) => plugin.inspect().commands.filter((c): c is Extract<Command, { type: T }> => c.type === type);
  const engine = (method: string, path: RegExp) => of("engine").filter((c) => c.method === method && path.test(c.path));
  return { plugin, app, of, engine, user: userEvent.setup() };
}

const loaded = (app: App) => waitFor(() => expect(app.store.get().loaded).not.toBeNull(), { timeout: 3000 });

describe("the screen", () => {
  it("adds a pasted list of links with Enter, each a cell in the row of songs", async () => {
    const { user, engine } = show("first-run");
    const links = screen.getByRole("textbox", { name: "LINKS" });
    await user.click(links);
    await user.paste("https://youtu.be/aaa1234567\nhttps://youtu.be/bbb7654321");
    expect((links as HTMLInputElement).value.trim()).toBe("https://youtu.be/aaa1234567 https://youtu.be/bbb7654321");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(engine("POST", /^\/jobs$/)).toHaveLength(1));
    expect((engine("POST", /^\/jobs$/)[0]?.body as { text: string }).text.split(/\s+/).filter(Boolean)).toEqual(["https://youtu.be/aaa1234567", "https://youtu.be/bbb7654321"]);
    const queue = screen.getByRole("list", { name: "Jobs" });
    await waitFor(() => expect(within(queue).getAllByRole("listitem")).toHaveLength(2));
    expect(within(queue).getByText("youtu.be/aaa…67")).toBeTruthy();
    expect((links as HTMLInputElement).value).toBe("");
  });

  it("says why a paste has no link, in the field", async () => {
    const { user } = show("first-run");
    await user.type(screen.getByRole("textbox", { name: "LINKS" }), "hello{Enter}");
    expect((await screen.findByRole("alert")).textContent).toMatch(/No YouTube link/);
  });

  it("says how many songs of a long playlist stayed out, until the next link", async () => {
    const { user, app } = show("first-run");
    const links = screen.getByRole("textbox", { name: "LINKS" });
    await user.type(links, "https://www.youtube.com/playlist?list=PLlong_00120{Enter}");
    expect(await screen.findByText("Only the playlist's first 50 songs were added: 70 stay out.")).toBeTruthy();
    expect(app.store.get().jobs).toMatchObject({ status: "ok", value: { length: 50 } });
    await user.type(links, "h");
    expect(screen.queryByText(/stay out/)).toBeNull();
  });

  it("picks a ready song: its render is asked for and loaded into the plugin", async () => {
    const { user, of, app } = show("six-stems");
    await loaded(app);
    await user.click(screen.getByRole("button", { name: /^Night Shift \(Extended Mix\): ready/ }));
    expect(screen.getByRole("heading", { level: 2, name: "Night Shift (Extended Mix)" })).toBeTruthy();
    await waitFor(() => expect(of("stems.load").some((l) => l.songId === "song-night-shift")).toBe(true), { timeout: 3000 });
    const load = of("stems.load").find((l) => l.songId === "song-night-shift")!;
    expect(load).toMatchObject({ bpm: 124, firstBeat: -4 });
    expect(load.files.map((f) => f.stem)).toEqual(["vocals", "drums", "bass", "other"]);
    await waitFor(() => expect(document.querySelectorAll("[data-lane]")).toHaveLength(4));
  });

  it("plays from the loop's start at the chosen LAUNCH, then stops", async () => {
    const { user, of, app, plugin } = show("stopped");
    await loaded(app);
    await user.click(screen.getByRole("radio", { name: "BEAT" }));
    await user.click(screen.getByRole("button", { name: "Play stems in sync with Live" }));
    expect(of("stems.play").at(-1)).toEqual({ type: "stems.play", fromBeat: 128, launch: "beat" });
    act(() => plugin.advance(30));
    // The player's own words are for a screen reader: on screen it is the button, the lanes and the playhead.
    expect(await screen.findByText("IN SYNC")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop stems" }));
    expect(of("stems.stop")).toHaveLength(1);
    expect(await screen.findByText("STOPPED")).toBeTruthy();
  });

  it("mutes and solos a lane in the plugin", async () => {
    const { user, of, app } = show("ready");
    await loaded(app);
    const mute = screen.getByRole("button", { name: "Mute VOCALS" });
    await user.click(mute);
    expect(mute.getAttribute("aria-pressed")).toBe("true");
    expect(of("stems.mix").at(-1)).toEqual({ type: "stems.mix", stem: "vocals", mute: true });
    await user.click(screen.getByRole("button", { name: "Solo DRUMS" }));
    expect(of("stems.mix").at(-1)).toEqual({ type: "stems.mix", stem: "drums", solo: true });
    await user.click(screen.getByRole("button", { name: "Send BASS" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Drag to Live: 3 WAV · 16 BARS" })).toBeTruthy());
    // Three stems and the full mix.
    expect(screen.getByRole("button", { name: /^Send to Live: 4 TRACKS · BARS 33–48 · ARRANGEMENT/ })).toBeTruthy();
    await user.click(mute);
    expect(mute.getAttribute("aria-pressed")).toBe("false");
  });

  it("DRAG drags the stems that are on and a lane's grip its stem: the render's WAVs with SEND SONG", async () => {
    const { user, of, app } = show("ready");
    await loaded(app);
    await user.click(screen.getByRole("radio", { name: "SONG", checked: false }));
    await user.click(screen.getByRole("button", { name: "Send DRUMS" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Drag to Live: 3 WAV · 192 BARS" }), { button: 0 });
    expect(of("drag.start").at(-1)?.files).toEqual([expect.stringMatching(/renders\/.*\/vocals\.wav$/), expect.stringMatching(/\/bass\.wav$/), expect.stringMatching(/\/other\.wav$/)]);
    // A lane's head drags its stem whether it is set to go or not.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Drag DRUMS to Live" }), { button: 0 });
    expect(of("drag.start").at(-1)?.files).toEqual([expect.stringMatching(/renders\/.*\/drums\.wav$/)]);
    // The keyboard's click (no press) drags too.
    fireEvent.click(screen.getByRole("button", { name: /^Drag to Live/ }), { detail: 0 });
    expect(of("drag.start")).toHaveLength(3);
  });

  it("SEND LOOP: the loop is cut as the pointer reaches DRAG or a lane's head, and they drag its clips", async () => {
    const { user, of, engine, app, plugin } = show("ready");
    await loaded(app);
    const drag = () => screen.getByRole("button", { name: /^Drag to Live/ });
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 16 BARS");
    const ready = () => waitFor(() => expect(app.store.get().clips.status).toBe("ready"));
    // The pointer over the ruler and the loop's tools cuts nothing.
    await user.hover(screen.getByRole("button", { name: "Double the loop" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(engine("POST", /\/clips$/)).toHaveLength(0);
    await user.hover(drag());
    await ready();
    const render = app.store.get().loaded!.render;
    expect(engine("POST", /\/clips$/).map((c) => c.body)).toEqual([{ renderId: render.id, startBeat: 128, endBeat: 192, stems: ["vocals", "drums", "bass", "other"] }]);
    // Another loop: the cut answers only when released, so the wait is seen however slow the machine is.
    let release = () => {};
    plugin.engine.world.clipHold = new Promise<void>((resolve) => (release = resolve));
    await user.click(screen.getByRole("button", { name: "Half the loop" }));
    await user.hover(screen.getByRole("button", { name: "Drag BASS to Live" }));
    await waitFor(() => expect(drag().getAttribute("aria-busy")).toBe("true"));
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 8 BARS");
    fireEvent.pointerDown(drag(), { button: 0 });
    fireEvent.pointerUp(drag(), { button: 0 });
    expect(of("drag.start")).toHaveLength(0);
    plugin.engine.world.clipHold = null;
    release();
    await ready();
    expect(drag().hasAttribute("aria-busy")).toBe(false);
    expect(of("drag.start")).toHaveLength(0);
    fireEvent.pointerDown(drag(), { button: 0 });
    expect(of("drag.start").at(-1)?.files).toEqual(["vocals", "drums", "bass", "other"].map((st) => expect.stringMatching(new RegExp(`/clips/${render.id}-128-160/${st}\\.wav$`))));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Drag BASS to Live" }), { button: 0 });
    expect(of("drag.start").at(-1)?.files).toEqual([expect.stringMatching(/clips\/.*\/bass\.wav$/)]);
    expect(of("drag.set").at(-1)?.items.map((i) => i.label)).toEqual(["VOCALS · 33–40", "DRUMS · 33–40", "BASS · 33–40", "OTHER · 33–40"]);
    expect(screen.getByRole("button", { name: "Send to Live: 5 TRACKS · BARS 33–40 · ARRANGEMENT · BAR 1" })).toBeTruthy();
    // Back to SONG and to LOOP: the clips come back from the last result, no third cut.
    await user.click(screen.getByRole("radio", { name: "SONG", checked: false }));
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 192 BARS");
    await user.click(screen.getByRole("radio", { name: "Loop, bars 33–40" }));
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 8 BARS");
    expect(engine("POST", /\/clips$/)).toHaveLength(2);
    // Sent with the loop: its range goes, and the message names its bars where they landed.
    await user.click(screen.getByRole("button", { name: /^Send to Live/ }));
    expect(engine("POST", /\/send$/)[0]?.body).toMatchObject({ range: { startBeat: 128, endBeat: 160 } });
    expect(await screen.findByText("5 tracks, 5 clips · bars 33–40 at Live bar 1")).toBeTruthy();
  });

  it("a cut that fails says why over the lanes, and is cut again on the next change; with no loop drawn both ways out take the song", async () => {
    const { user, plugin, engine, app } = show("ready");
    await loaded(app);
    const drag = () => screen.getByRole("button", { name: /^Drag to Live/ });
    plugin.engine.world.clipFailure = { status: 500, error: "Disk full.", fix: "Free some space." };
    await user.hover(drag());
    await waitFor(() => expect(engine("POST", /\/clips$/)).toHaveLength(1));
    expect(await screen.findByText("LOOP NOT CUT")).toBeTruthy();
    expect(screen.getByText("Free some space.")).toBeTruthy();
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: CUT FAILED");
    plugin.engine.world.clipFailure = null;
    act(() => app.actions.setLoopRegion({ startBeat: 128, endBeat: 160 }));
    await waitFor(() => expect(app.store.get().clips.status).toBe("ready"));
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 8 BARS");
    expect(screen.queryByText("LOOP NOT CUT")).toBeNull();
    act(() => app.actions.setOptions({ loopRegion: null, loop: false }));
    const loop = screen.getByRole("radio", { name: "Loop" }) as HTMLButtonElement;
    expect(loop.disabled).toBe(true);
    expect(loop.title).toBe("Draw a loop on the lanes first");
    expect(drag().getAttribute("aria-label")).toBe("Drag to Live: 4 WAV · 192 BARS");
    expect(screen.getByRole("button", { name: "Send to Live: 5 TRACKS · ARRANGEMENT · BAR 1" })).toBeTruthy();
  });

  it("FOLLOW LIVE is on from the start: the plugin follows Live from the start mark, again when it moves, and not when off", async () => {
    const { user, of, app } = show("stopped");
    await loaded(app);
    const toggle = screen.getByRole("button", { name: "Follow Live's play and stop" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(of("stems.follow").at(-1)).toEqual({ type: "stems.follow", follow: { fromBeat: 128 } }));
    act(() => app.actions.setLoopRegion({ startBeat: 144, endBeat: 160 }));
    expect(of("stems.follow").at(-1)?.follow).toEqual({ fromBeat: 144 });
    await user.click(toggle);
    expect(of("stems.follow").at(-1)?.follow).toBeNull();
    await waitFor(() => expect(app.store.get().plugin?.player?.follow).toBeNull());
    expect(screen.getByRole("button", { name: "Play stems in sync with Live" }).getAttribute("title")).not.toMatch(/FOLLOW LIVE/);
  });

  it("sends with the method the send row says", async () => {
    const { user, engine, app } = show("ready");
    await loaded(app);
    const footer = document.querySelector("footer")!;
    await user.click(within(footer).getByRole("radio", { name: "WARP" }));
    await user.click(within(footer).getByRole("button", { name: /^Send to Live/ }));
    await waitFor(() => expect(engine("POST", /\/send$/)[0]?.body).toMatchObject({ method: "warp" }));
  });

  it("sends to Live and says what it made; a failure says why and the fix", async () => {
    const ok = show("ready");
    await loaded(ok.app);
    await ok.user.click(screen.getByRole("radio", { name: "SONG", checked: false }));
    await ok.user.click(screen.getByRole("button", { name: "Send to Live: 5 TRACKS · ARRANGEMENT · BAR 1" }));
    expect(await screen.findByText("SENT")).toBeTruthy();
    expect(screen.getByText("5 tracks, 5 clips · song bar 1 at Live bar 2, after its pickup")).toBeTruthy();
    cleanup();
    const bad = show("send-error");
    await loaded(bad.app);
    await bad.user.click(screen.getByRole("button", { name: /^Send to Live/ }));
    expect(await screen.findByText("NOT SENT")).toBeTruthy();
    expect(screen.getByText(/Turn Arrangement Record off/)).toBeTruthy();
    await bad.user.click(screen.getByRole("button", { name: "Close the send message" }));
    expect(screen.queryByText("NOT SENT")).toBeNull();
  });

  it("fixes the song's key from KEY: the engine keeps it and the stems move to match", async () => {
    const { user, engine, app } = show("ready");
    await loaded(app);
    await user.click(screen.getByRole("button", { name: /^Song key A MIN/ }));
    await user.click(within(screen.getByRole("dialog", { name: "Set the song's key" })).getByRole("button", { name: "E MIN, 9A" }));
    await waitFor(() => expect(engine("PATCH", /\/key$/)[0]?.body).toEqual({ key: { root: 4, mode: "minor" } }));
    expect(await screen.findByRole("button", { name: "Song key E MIN, set by you: details and change" })).toBeTruthy();
    await waitFor(() => expect(app.store.get().loaded?.render.shift).toBe(-4), { timeout: 3000 });
  });

  it("without the bridge the stems play in the key picked by hand, and SEND's button is the way to fix it", async () => {
    const { user } = show("bridge-missing");
    const radio = await screen.findByRole("radio", { name: "Your key, D MIN: change" });
    expect(radio.getAttribute("aria-checked")).toBe("true");
    await user.click(radio);
    await user.click(within(screen.getByRole("dialog", { name: "Play in" })).getByRole("button", { name: "E MIN, 9A" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Your key, E MIN: change" })).toBeTruthy());
    expect(document.querySelector("footer")!.querySelector("[aria-haspopup=dialog]")?.textContent).toBe("CONNECT BRIDGE");
    await user.click(screen.getByRole("button", { name: "Send to Live needs the bridge: connect bridge" }));
    expect(within(screen.getByRole("dialog", { name: "Bridge to Live" })).getByText(/Control Surface in Settings/)).toBeTruthy();
  });

  it("the bridge's help closes once it connects, and does not come back by itself when Live closes", async () => {
    const { user, plugin } = show("bridge-missing");
    const missing = plugin.engine.world.health.bridge;
    await user.click(await screen.findByRole("button", { name: "Send to Live needs the bridge: connect bridge" }));
    const help = () => screen.queryByRole("dialog", { name: "Bridge to Live" });
    expect(help()).toBeTruthy();
    plugin.engine.setBridge({ ...missing, status: "connected" });
    await screen.findByRole("button", { name: /^Send to Live: / });
    expect(help()).toBeNull();
    plugin.engine.setBridge(missing);
    await screen.findByRole("button", { name: "Send to Live needs the bridge: connect bridge" });
    expect(help()).toBeNull();
  });

  it("Tab reaches every group of choices: it stops on one that can be pressed", async () => {
    const { app } = show("bridge-missing");
    await loaded(app);
    act(() => app.actions.setOptions({ shift: 1 }));
    for (const group of screen.getAllByRole("radiogroup")) {
      const radios = within(group).getAllByRole<HTMLButtonElement>("radio");
      if (radios.every((r) => r.disabled)) continue;
      expect([group.getAttribute("aria-label"), radios.filter((r) => r.tabIndex === 0).map((r) => r.disabled)]).toEqual([group.getAttribute("aria-label"), [false]]);
    }
  });

  it("PICK plays in a key of the producer's while Live has its own, and LIVE goes back", async () => {
    const { user, app } = show("ready");
    await loaded(app);
    await user.click(screen.getByRole("radio", { name: "Pick the key to play in" }));
    // Nothing changes until a key is picked: LIVE is still what plays.
    expect(screen.getByRole("radio", { name: "Live's key, C MIN" }).getAttribute("aria-checked")).toBe("true");
    await user.click(within(screen.getByRole("dialog", { name: "Play in" })).getByRole("button", { name: "D MIN, 7A" }));
    expect(screen.getByRole("radio", { name: "Your key, D MIN: change" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByLabelText("Plays in D MIN")).toBeTruthy();
    await waitFor(() => expect(app.store.get().loaded?.render.shift).toBe(5), { timeout: 3000 });
    await user.click(screen.getByRole("radio", { name: "Live's key, C MIN" }));
    expect(screen.getByLabelText("Plays in C MIN")).toBeTruthy();
  });

  it("SONGS lists every song on this computer, finds one by its key, and brings back one taken off the row", async () => {
    const { user, app } = show("six-stems");
    await loaded(app);
    const row = screen.getByRole("list", { name: "Jobs" });
    await user.click(screen.getByRole("button", { name: "Take Night Shift (Extended Mix) off the row" }));
    await waitFor(() => expect(within(row).getAllByRole("listitem")).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "All songs" }));
    const list = within(screen.getByRole("dialog", { name: "Songs" }));
    expect(list.getAllByRole("button")).toHaveLength(2);
    await user.type(list.getByRole("textbox", { name: "Search the songs" }), "a min");
    expect(list.getAllByRole("button").map((b) => b.title)).toEqual(["Night Shift (Extended Mix)"]);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog", { name: "Songs" })).toBeNull();
    expect(app.store.get().options.songId).toBe("song-night-shift");
    expect(within(row).getByRole("heading", { level: 2, name: "Night Shift (Extended Mix)" })).toBeTruthy();
  });

  it("says in the button that SEND TO LIVE will change Live's tempo", async () => {
    const { user, app } = show("ready");
    await loaded(app);
    expect(screen.getByRole("button", { name: /^Send to Live/ }).textContent).toBe("SEND TO LIVE");
    await user.click(screen.getByRole("radio", { name: "The song's tempo, 123.62" }));
    expect(screen.getByRole("button", { name: /^Send to Live/ }).textContent).toBe("SEND TO LIVESETS LIVE TO 123.62");
    expect(document.querySelector("[data-heard]")?.textContent).toBe("PLAYS AT 124.00 UNTIL SENT");
  });

  it("shows a control's tooltip from st_hover while the plugin window is not the key one", async () => {
    const plugin = createMockPlugin({ scene: "ready", latency: 0, tickMs: 0 });
    let hover: ((at: { x: number; y: number } | null) => void) | null = null;
    const withHover = Object.assign(plugin, {
      onHover: (fn: typeof hover) => {
        hover = fn;
        return () => (hover = null);
      },
    });
    const app = startApp(withHover, FAST);
    running.push({ plugin, app });
    render(<AppView app={app} />);
    await loaded(app);
    const loop = screen.getByRole("button", { name: /^Loop 33–48/ });
    document.elementFromPoint = () => loop;
    act(() => hover?.({ x: 400, y: 410 }));
    expect((await screen.findByRole("tooltip", {}, { timeout: 2000 })).textContent).toBe(loop.getAttribute("title"));
    act(() => hover?.(null));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("cuts the loop for a mouse only the plugin sees: over DRAG in a window that is not the key one, and over the drag strip", async () => {
    for (const over of ["DRAG", "strip"] as const) {
      const plugin = createMockPlugin({ scene: "ready", latency: 0, tickMs: 0 });
      type At = { x: number; y: number } | null;
      const hovers: ((at: At) => void)[] = [];
      const strips: (() => void)[] = [];
      const hover = (at: At) => act(() => hovers.forEach((fn) => fn(at)));
      const app = startApp(
        Object.assign(plugin, {
          onHover: (fn: (at: At) => void) => (hovers.push(fn), () => {}),
          onStrip: (fn: () => void) => (strips.push(fn), () => {}),
        }),
        FAST,
      );
      running.push({ plugin, app });
      const { unmount } = render(<AppView app={app} />);
      await loaded(app);
      let under: Element = screen.getByRole("button", { name: "Double the loop" });
      document.elementFromPoint = () => under;
      hover({ x: 100, y: 240 });
      await new Promise((r) => setTimeout(r, 60));
      expect(app.store.get().clips.status).toBe("idle");
      if (over === "DRAG") {
        under = screen.getByRole("button", { name: /^Drag to Live/ });
        hover({ x: 1030, y: 810 });
      } else {
        hover(null);
        act(() => strips.forEach((fn) => fn()));
      }
      await waitFor(() => expect(app.store.get().clips.status).toBe("ready"));
      unmount();
    }
  });

  it("draws a loop with the mouse on the ruler, resizes it by its edge, and a click on a lane sets the start", async () => {
    const { of, app } = show("ready");
    await loaded(app);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    // The view is bars 29 to 52 (beats 112 to 208) over 800 px, from x 200; the ruler is its top 22 px.
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const x = (beat: number) => 200 + ((beat - 112) / 96) * 800;
    fireEvent.pointerDown(surface, { clientX: x(121), clientY: 310, button: 0, pointerId: 1 });
    fireEvent.pointerMove(surface, { clientX: x(130), clientY: 310, pointerId: 1 });
    fireEvent.pointerMove(surface, { clientX: x(141), clientY: 310, pointerId: 1 });
    fireEvent.pointerUp(surface, { clientX: x(141), clientY: 310, pointerId: 1 });
    expect(app.store.get().options).toMatchObject({ loop: true, loopRegion: { startBeat: 120, endBeat: 144 } });
    await waitFor(() => expect(of("stems.loop").at(-1)).toEqual({ type: "stems.loop", loop: { startBeat: 120, endBeat: 144 } }));
    expect(screen.getByRole("button", { name: "Loop 31–36 · 6 bars" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("radio", { name: "Loop, bars 31–36" }).getAttribute("aria-checked")).toBe("true");
    // Its end edge, dragged on a lane to bar 41.
    fireEvent.pointerDown(surface, { clientX: x(144), clientY: 500, button: 0, pointerId: 1 });
    fireEvent.pointerMove(surface, { clientX: x(161), clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(surface, { clientX: x(161), clientY: 500, pointerId: 1 });
    expect(app.store.get().options.loopRegion).toEqual({ startBeat: 120, endBeat: 160 });
    // A press on a lane that does not move, outside the loop: the start mark, on its bar, and the loop stays drawn, off.
    fireEvent.pointerDown(surface, { clientX: x(170.3), clientY: 500, button: 0, pointerId: 1 });
    fireEvent.pointerUp(surface, { clientX: x(170.3) + 1, clientY: 500, pointerId: 1 });
    expect(app.store.get().cueBeat).toBe(168);
    expect(app.store.get().options).toMatchObject({ loop: false, loopRegion: { startBeat: 120, endBeat: 160 } });
    // A double-click on the ruler loops that bar.
    fireEvent.doubleClick(surface, { clientX: x(185), clientY: 310 });
    expect(app.store.get().options.loopRegion).toEqual({ startBeat: 184, endBeat: 188 });
  });

  it("a press on the loop that does not move is a click: it marks the start, and an edge let go never switches LOOP off", async () => {
    const { of, app } = show("ready");
    await loaded(app);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const x = (beat: number) => 200 + ((beat - 112) / 96) * 800;
    const click = (beat: number, y: number) => {
      fireEvent.pointerDown(surface, { clientX: x(beat), clientY: y, button: 0, pointerId: 1 });
      fireEvent.pointerMove(surface, { clientX: x(beat) + 2, clientY: y, pointerId: 1 });
      fireEvent.pointerUp(surface, { clientX: x(beat) + 2, clientY: y, pointerId: 1 });
    };
    // LOOP on, playing: on the ruler too, a click inside plays from there. The edges (beats 128 and 192) stay in the loop.
    for (const [beat, from] of [[145, 144], [127.5, 128], [192.5, 188]] as const) {
      click(beat, 310);
      expect(of("stems.play").at(-1)).toMatchObject({ fromBeat: from });
      expect(app.store.get().options).toMatchObject({ loop: true, loopRegion: { startBeat: 128, endBeat: 192 } });
    }
    // LOOP off: the start mark goes where the click was, inside the loop, on its edge or out of it.
    act(() => app.actions.toggleLoop());
    for (const [beat, y, mark] of [[161, 310, 160], [192.5, 500, 192], [127.5, 310, 124]] as const) {
      click(beat, y);
      expect(app.store.get().cueBeat).toBe(mark);
    }
    expect(app.store.get().options.loopRegion).toEqual({ startBeat: 128, endBeat: 192 });
  });

  it("keeps a loop whose release comes before the drag was drawn (a quick flick: move and release in one go)", async () => {
    const { app: ready } = show("ready");
    await loaded(ready);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const x = (beat: number) => 200 + ((beat - 112) / 96) * 800;
    // All three in one act: React renders nothing between them, as when the events share a task.
    act(() => {
      surface.dispatchEvent(createEvent.pointerDown(surface, { clientX: x(121), clientY: 310, button: 0, pointerId: 1 }));
      surface.dispatchEvent(createEvent.pointerMove(surface, { clientX: x(141), clientY: 310, pointerId: 1 }));
      surface.dispatchEvent(createEvent.pointerUp(surface, { clientX: x(141), clientY: 310, pointerId: 1 }));
    });
    expect(ready.store.get().options).toMatchObject({ loop: true, loopRegion: { startBeat: 120, endBeat: 144 } });
  });

  it("zooms around the mouse with the wheel and with ⌘ and the wheel, pans with Shift and the wheel, and FIT shows the song", async () => {
    const { user, app } = show("ready");
    await loaded(app);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const lanes = document.getElementById("timeline-lanes")!;
    const at160 = 200 + ((160 - 112) / 96) * 800;
    fireEvent.wheel(lanes, { ctrlKey: true, deltaY: -100, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view).toEqual({ startBeat: 136, beats: 48 });
    expect(lanes.getAttribute("data-span")).toBe("12 bars");
    fireEvent.wheel(lanes, { shiftKey: true, deltaY: 100, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view).toEqual({ startBeat: 142, beats: 48 });
    // A plain wheel notch down (100 px): one step out, ×1.25, around beat 166 under the mouse.
    expect(fireEvent.wheel(lanes, { deltaY: 100, clientX: at160, clientY: 500 })).toBe(false);
    expect(app.store.get().options.view).toEqual({ startBeat: 136, beats: 60 });
    // And a notch up: ×0.8, back to where it was.
    fireEvent.wheel(lanes, { deltaY: -100, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view?.beats).toBeCloseTo(48, 9);
    expect(app.store.get().options.view?.startBeat).toBeCloseTo(142, 9);
    await user.click(screen.getByRole("button", { name: "Fit the whole song" }));
    expect(app.store.get().options.view).toEqual({ startBeat: -4, beats: 772 });
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(lanes.getAttribute("data-span")).toBe("96½ bars");
  });

  it("zooms with a WebKit pinch (gesturechange and its scale) around where the pointer last was", async () => {
    const { app } = show("ready");
    await loaded(app);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const lanes = document.getElementById("timeline-lanes")!;
    const lane = lanes.querySelector("[data-lane]")!;
    /** A pinch event as WebKit sends it; jsdom has no GestureEvent, so its scale is set by hand. */
    const pinch = (type: string, scale: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "scale", { value: scale });
      return fireEvent(lane, e);
    };
    // The pointer a quarter into the view (beat 136 of 112..208): the pinch keeps that beat in place.
    fireEvent.pointerMove(lane, { clientX: 200 + ((136 - 112) / 96) * 800, clientY: 500, pointerId: 1 });
    expect(pinch("gesturestart", 1)).toBe(false);
    expect(pinch("gesturechange", 2)).toBe(false);
    expect(app.store.get().options.view).toEqual({ startBeat: 124, beats: 48 });
    expect(document.getElementById("timeline-lanes")?.getAttribute("data-view")).toBe("124,48");
    // Back to the scale it started at: the span it had, the same beat under the pointer.
    pinch("gesturechange", 1);
    expect(app.store.get().options.view).toEqual({ startBeat: 112, beats: 96 });
    pinch("gestureend", 1);
    // A new pinch counts from 1 again: fingers together zoom out.
    pinch("gesturestart", 1);
    pinch("gesturechange", 0.5);
    expect(app.store.get().options.view).toEqual({ startBeat: 88, beats: 192 });
    pinch("gestureend", 0.5);
    // The wheel, with ⌘ or without, while a pinch runs: WebKit's gesture wins, no second zoom.
    pinch("gesturestart", 1);
    expect(fireEvent.wheel(lane, { ctrlKey: true, deltaY: -100, clientX: 400, clientY: 500 })).toBe(false);
    expect(fireEvent.wheel(lane, { deltaY: -100, clientX: 400, clientY: 500 })).toBe(false);
    expect(app.store.get().options.view).toEqual({ startBeat: 88, beats: 192 });
  });

  it("counts a wheel's lines and pages in px, so a mouse wheel in WebKit zooms and pans at a sane speed", async () => {
    const { app } = show("ready");
    await loaded(app);
    const surface = document.querySelector<HTMLElement>("[data-timeline-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 200, top: 300, width: 800, height: 400, right: 1000, bottom: 700, x: 200, y: 300, toJSON: () => ({}) });
    const lanes = document.getElementById("timeline-lanes")!;
    const at160 = 200 + ((160 - 112) / 96) * 800;
    // One notch of 3 lines with ⌘: 48 px, the span × e^-0.48, around beat 160.
    fireEvent.wheel(lanes, { ctrlKey: true, deltaY: -3, deltaMode: 1, clientX: at160, clientY: 500 });
    const v1 = app.store.get().options.view!;
    expect(v1.beats).toBeCloseTo(96 * Math.exp(-0.48), 6);
    expect(v1.startBeat + v1.beats / 2).toBeCloseTo(160, 6);
    // Shift and 5 lines: 80 px of the lanes' 800, a tenth of the span.
    fireEvent.wheel(lanes, { shiftKey: true, deltaY: 5, deltaMode: 1, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view!.startBeat).toBeCloseTo(v1.startBeat + v1.beats / 10, 6);
    // A page sideways: the lanes' width, a whole span.
    const v2 = app.store.get().options.view!;
    fireEvent.wheel(lanes, { deltaX: 1, deltaMode: 2, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view!.startBeat).toBeCloseTo(v2.startBeat + v2.beats, 6);
    // A mouse notch in WebKit without ⌘: 3 lines, 48 px, held to one step of ×1.25.
    const v3 = app.store.get().options.view!;
    fireEvent.wheel(lanes, { deltaY: 3, deltaMode: 1, clientX: at160, clientY: 500 });
    expect(app.store.get().options.view!.beats).toBeCloseTo(v3.beats * 1.25, 6);
  });

  it("leaves Space to Live: after a click it drops the focus instead of pressing the button again", async () => {
    const { user, app } = show("ready");
    await loaded(app);
    const loop = screen.getByRole("button", { name: /^Loop 33–48/ });
    await user.click(loop);
    expect(loop.getAttribute("aria-pressed")).toBe("false");
    await user.keyboard(" ");
    expect(document.activeElement).toBe(document.body);
    expect(loop.getAttribute("aria-pressed")).toBe("false");
  });
});
