import type { Command } from "@shared/contract";
import { afterEach, describe, expect, it } from "vitest";
import { createMockPlugin, type MockPlugin } from "../bridge/mock";
import type { SceneName } from "../bridge/mock/scenes";
import { createController, type Controller, type Pace } from "./controller";
import { FAST, until } from "./test-pace";
import { keyPlanOf, sendBlock, songOf } from "./derive";

const running: { plugin: MockPlugin; controller: Controller }[] = [];
afterEach(() => {
  running.splice(0).forEach(({ plugin, controller }) => {
    controller.dispose();
    plugin.dispose();
  });
});

function start(scene: SceneName, pace: Partial<Pace> = {}) {
  const plugin = createMockPlugin({ scene, latency: 0, tickMs: 0 });
  const controller = createController(plugin, { ...FAST, ...pace });
  controller.start();
  running.push({ plugin, controller });
  const commands = () => plugin.inspect().commands;
  const of = <T extends Command["type"]>(type: T) => commands().filter((c): c is Extract<Command, { type: T }> => c.type === type);
  const engine = (method: string, path: RegExp) => of("engine").filter((c) => c.method === method && path.test(c.path));
  const state = () => controller.store.get();
  return { plugin, controller, state, of, engine, actions: controller.actions };
}

describe("controller", () => {
  it("comes back with the options the Live set saved", async () => {
    const { state } = start("ready");
    await until(() => state().hydrated, "hydration");
    expect(state().options).toMatchObject({ songId: "song-night-shift", loop: true, loopRegion: { startBeat: 128, endBeat: 192 }, view: { startBeat: 112, beats: 96 } });
  });

  it("asks for the render after the debounce and does not reload what the plugin already plays", async () => {
    const { plugin, state, of, engine } = start("ready");
    plugin.advance(0);
    await until(() => state().render.status === "done", "the render");
    expect(engine("POST", /\/render$/)).toHaveLength(1);
    expect(engine("POST", /\/render$/)[0]?.body).toMatchObject({ bpm: 124, shift: 3, method: "print", formant: true, pitchDrums: false, stems: ["vocals", "drums", "bass", "other"] });
    expect(of("stems.load")).toHaveLength(0);
    expect(state().loaded?.render.gridCheck.bar).toBe(64);
  });

  it("loads a new render into the plugin with its files, tempo and first beat, then its mutes and solos", async () => {
    const { plugin, state, of, actions } = start("stopped");
    plugin.advance(0);
    await until(() => state().hydrated && !!songOf(state()), "the song");
    actions.toggleMute("bass");
    await until(() => of("stems.load").length === 1, "stems.load");
    const load = of("stems.load")[0]!;
    expect(load).toMatchObject({ songId: "song-night-shift", bpm: 124, firstBeat: -4 });
    expect(load.files.map((f) => f.stem)).toEqual(["vocals", "drums", "bass", "other"]);
    await until(() => of("stems.mix").length === 4, "the mix after the load");
    expect(of("stems.mix").find((m) => m.stem === "bass")).toMatchObject({ mute: true, solo: false });
    expect(of("stems.loop").at(-1)).toEqual({ type: "stems.loop", loop: { startBeat: 128, endBeat: 192 } });
    expect(of("drag.set").at(-1)?.items).toEqual(load.files.map((f) => ({ id: f.stem, file: f.file, label: f.stem.toUpperCase() })));
  });

  it("waits for Live's tempo to rest 600 ms (here 40) before it renders again, and keeps the mix", async () => {
    const { plugin, state, of, engine, actions } = start("stopped", { render: 60 });
    plugin.advance(0);
    await until(() => of("stems.load").length === 1, "the first load");
    actions.toggleSolo("vocals");
    for (const bpm of [125, 126, 127, 128]) {
      plugin.setHost({ bpm });
      plugin.advance(0);
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(engine("POST", /\/render$/)).toHaveLength(1);
    await until(() => of("stems.load").length === 2, "the second load");
    expect(engine("POST", /\/render$/)).toHaveLength(2);
    expect(of("stems.load")[1]?.bpm).toBe(128);
    await until(() => of("stems.mix").filter((m) => m.stem === "vocals" && m.solo === true).length === 2, "the solo again");
    expect(state().loaded?.render.bpm).toBe(128);
  });

  it("renders again after a grid fix, a key fix, SHIFT, the formant or PITCH DRUMS", async () => {
    const { plugin, state, engine, actions } = start("stopped");
    plugin.advance(0);
    await until(() => state().render.status === "done", "the render");
    const renders = () => engine("POST", /\/render$/).length;
    const changes: [string, () => unknown][] = [
      ["SHIFT", () => actions.setOptions({ shift: -2 })],
      ["formant", () => actions.setOptions({ formant: false })],
      ["PITCH DRUMS", () => actions.setOptions({ pitchDrums: true })],
      ["grid", () => actions.fixGrid("downbeatLater")],
      ["key", () => actions.fixKey({ root: 4, mode: "minor" })],
    ];
    for (const [what, change] of changes) {
      const before = renders();
      await change();
      await until(() => renders() === before + 1 && state().render.status === "done", `a render after ${what}`);
    }
    expect(engine("POST", /\/render$/).at(-1)?.body).toMatchObject({ formant: false, pitchDrums: true });
  });

  it("plays from the loop, or from the start mark, at the LAUNCH boundary, and stops", async () => {
    const { plugin, state, of, actions } = start("stopped");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.setLaunch("beat");
    actions.togglePlay();
    expect(of("stems.play").at(-1)).toEqual({ type: "stems.play", fromBeat: 128, launch: "beat" });
    await until(() => state().plugin?.player?.status !== "stopped", "the player");
    // With LOOP on, playback starts at the loop; off, at the mark a click set.
    actions.toggleLoop();
    actions.cue(140);
    expect(of("stems.play").at(-1)).toEqual({ type: "stems.play", fromBeat: 140, launch: "beat" });
    actions.togglePlay();
    expect(of("stems.stop")).toHaveLength(1);
  });

  it("saves the options with the Live set once they change", async () => {
    const { plugin, state, actions } = start("ready");
    await until(() => state().hydrated, "hydration");
    actions.setOptions({ target: "session", locators: true });
    await until(() => (plugin.inspect().state.savedUi as { options?: { target?: string } })?.options?.target === "session", "state.save");
    expect(plugin.inspect().state.savedUi).toMatchObject({ v: 1, options: { songId: "song-night-shift", target: "session", locators: true } });
  });

  it("aims at the key picked by hand without the bridge, and cannot send", async () => {
    const { state } = start("bridge-missing");
    await until(() => state().health.status === "ok" && state().live.status === "ok" && !!songOf(state()), "the engine");
    expect(keyPlanOf(state())).toMatchObject({ from: "manual", target: { root: 2, mode: "minor" }, shift: 5 });
    expect(sendBlock(state())).toBe("NO BRIDGE");
  });

  it("sends the song to Live with the footer's choices and keeps the result", async () => {
    const { state, engine, actions } = start("ready");
    await until(() => sendBlock(state()) === null, "sendable");
    actions.toggleSend("drums");
    await actions.sendToLive();
    expect(engine("POST", /\/send$/)[0]?.body).toMatchObject({ bpm: 124, shift: 3, method: "print", stems: ["vocals", "bass", "other"], target: "arrangement", start: "bar1", tempo: "live", atSelected: true, fullMix: true, locators: false });
    expect(state().send).toMatchObject({ status: "sent", result: { tracks: 4, clips: 4, startBeat: 4 } });
  });

  it("adds links, follows the queue, retries, removes and clears", async () => {
    const { state, engine, actions } = start("ready");
    await until(() => state().jobs.status === "ok", "the queue");
    expect(await actions.addLinks("https://youtu.be/new1234567\nhttps://youtu.be/new7654321")).toBe(true);
    expect(engine("POST", /^\/jobs$/)[0]?.body).toEqual({ text: "https://youtu.be/new1234567\nhttps://youtu.be/new7654321", layout: 4, quality: "best" });
    expect(await actions.addLinks("nothing here")).toBe(false);
    expect(state().links.error?.message).toBe("No YouTube link in what you pasted.");
    await actions.retryJob("job-warehouse");
    await actions.removeJob("job-soulful");
    await actions.clearDone();
    await until(() => !!state().jobs.status && (state().jobs as { value?: { id: string }[] }).value?.every((j) => j.id !== "job-soulful") === true, "the removal");
    expect(engine("POST", /retry$/)).toHaveLength(1);
    expect(engine("DELETE", /job-soulful/)).toHaveLength(1);
    expect(engine("POST", /clear-done$/)).toHaveLength(1);
  });

  it("puts 4/6 STEMS and MODEL in the engine's settings", async () => {
    const { state, engine, actions } = start("ready");
    await until(() => state().settings.status === "ok", "the settings");
    await actions.setLayout(6);
    await actions.setQuality("fast");
    expect(engine("PUT", /^\/settings$/).map((c) => c.body)).toEqual([
      { layout: 6, quality: "best", stemsFolder: "~/Music/Stemista" },
      { layout: 6, quality: "fast", stemsFolder: "~/Music/Stemista" },
    ]);
  });

  it("without LOOP the lanes page on when the playhead plays out of them", async () => {
    const { plugin, state, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.toggleLoop();
    await until(() => plugin.inspect().state.player?.loop === null, "the loop off");
    plugin.advance(0);
    plugin.advance(((208 - 153.6 + 0.5) * 60_000) / 124);
    expect(state().options.view).toEqual({ startBeat: 208, beats: 96 });
  });

  it("does not follow the playhead for 3 s after the producer zooms or pans", async () => {
    const { plugin, state, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.toggleLoop();
    await until(() => plugin.inspect().state.player?.loop === null, "the loop off");
    actions.zoomAround(0.5, 144);
    expect(state().options.view).toEqual({ startBeat: 128, beats: 48 });
    plugin.advance(0);
    plugin.advance(((180 - 153.6) * 60_000) / 124);
    expect(state().options.view).toEqual({ startBeat: 128, beats: 48 });
    actions.fit();
    expect(state().options.view).toEqual({ startBeat: -4, beats: 772 });
    actions.zoom(1);
    expect(state().options.view?.beats).toBe(386);
    actions.panBy(-1000);
    expect(state().options.view?.startBeat).toBe(-4);
  });

  it("a loop drawn turns LOOP on and goes to the plugin; LOOP clears and restores it", async () => {
    const { plugin, state, of, actions } = start("stopped");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.setLoopRegion({ startBeat: 16, endBeat: 32 });
    await until(() => of("stems.loop").at(-1)?.loop?.startBeat === 16, "the new loop");
    expect(state().options).toMatchObject({ loop: true, loopRegion: { startBeat: 16, endBeat: 32 } });
    actions.toggleLoop();
    await until(() => of("stems.loop").at(-1)?.loop === null, "the loop cleared");
    expect(state().options.loopRegion).toEqual({ startBeat: 16, endBeat: 32 });
    actions.toggleLoop();
    await until(() => of("stems.loop").at(-1)?.loop?.endBeat === 32, "the loop back");
  });

  it("LOOP with no loop drawn loops the whole bars on screen", async () => {
    const { plugin, state, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.setOptions({ loop: false, loopRegion: null, view: { startBeat: 130, beats: 40 } });
    actions.toggleLoop();
    expect(state().options).toMatchObject({ loop: true, loopRegion: { startBeat: 132, endBeat: 168 } });
  });
});
