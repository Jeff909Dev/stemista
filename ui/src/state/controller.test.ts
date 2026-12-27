import type { Command } from "@shared/contract";
import { afterEach, describe, expect, it } from "vitest";
import { createMockPlugin, type MockPlugin } from "../bridge/mock";
import type { SceneName } from "../bridge/mock/scenes";
import { createController, type Controller, type Pace } from "./controller";
import { FAST, until } from "./test-pace";
import { dragSource, keyPlanOf, playBpmOf, sendBlock, setsLiveTo, soloOf, songOf, startMark } from "./derive";
import { lockStatus } from "./lock-status";

const running: { plugin: MockPlugin; controller: Controller }[] = [];
afterEach(() => {
  running.splice(0).forEach(({ plugin, controller }) => {
    controller.dispose();
    plugin.dispose();
  });
});

function start(scene: SceneName, pace: Partial<Pace> = {}, over: { hostless?: boolean } = {}) {
  const plugin = Object.assign(createMockPlugin({ scene, latency: 0, tickMs: 0 }), over);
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
    actions.setOptions({ sendRange: "song" });
    actions.toggleMute("bass");
    await until(() => of("stems.load").length === 1, "stems.load");
    const load = of("stems.load")[0]!;
    expect(load).toMatchObject({ songId: "song-night-shift", bpm: 124, firstBeat: -4 });
    expect(load.files.map((f) => f.stem)).toEqual(["vocals", "drums", "bass", "other"]);
    await until(() => of("stems.mix").length === 6, "every stem's mix after the load");
    expect(of("stems.mix").find((m) => m.stem === "bass")).toMatchObject({ mute: true, solo: false });
    expect(of("stems.loop").at(-1)).toEqual({ type: "stems.loop", loop: { startBeat: 128, endBeat: 192 } });
    expect(of("drag.set").at(-1)?.items).toEqual(load.files.map((f) => ({ id: f.stem, file: f.file, label: f.stem.toUpperCase() })));
  });

  it("waits for Live's tempo to rest 600 ms (here 40) before it renders again, and keeps the mix", async () => {
    const { plugin, state, of, engine, actions } = start("stopped", { render: 60 });
    plugin.advance(0);
    await until(() => !!state().loaded, "the first load");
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
    actions.setOptions({ sendRange: "song" });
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
    expect(state().links.error?.message).toBe("No YouTube links in the text");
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

  it("drawing a loop makes it what leaves; LOOP off, or a click outside it, goes back to the song", async () => {
    const { plugin, state, actions } = start("loop-gone");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.setLoopRegion({ startBeat: 160, endBeat: 176 });
    expect(state().options).toMatchObject({ loop: true, sendRange: "loop" });
    actions.toggleLoop();
    expect(state().options).toMatchObject({ loop: false, sendRange: "song", loopRegion: { startBeat: 160, endBeat: 176 } });
    actions.toggleLoop();
    // Inside the loop a click moves nothing it holds; outside, it leaves the loop and marks the start.
    actions.cue(164);
    expect(state().options).toMatchObject({ loop: true, sendRange: "loop" });
    expect(startMark(state())).toBe(160);
    actions.cue(200);
    expect(state().options).toMatchObject({ loop: false, sendRange: "song", loopRegion: { startBeat: 160, endBeat: 176 } });
    expect(startMark(state())).toBe(200);
  });

  it("a click inside the loop while it plays starts from there, and the loop goes on", async () => {
    const { plugin, state, of, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.cue(144);
    expect(of("stems.play").at(-1)).toMatchObject({ fromBeat: 144 });
    expect(state().options.loop).toBe(true);
  });

  it("½, ×2, ‹ and › change the loop from its start or by its length, the lanes follow, and the one before comes back", async () => {
    const { plugin, state, actions } = start("stopped");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    const loop = () => state().options.loopRegion;
    actions.halveLoop();
    expect(loop()).toEqual({ startBeat: 128, endBeat: 160 });
    actions.doubleLoop();
    actions.jumpLoop(1);
    expect(loop()).toEqual({ startBeat: 192, endBeat: 256 });
    // Bars 49 to 64 were off the screen's right edge (bar 52): the view moved on by the loop's length.
    expect(state().options.view).toEqual({ startBeat: 176, beats: 96 });
    actions.jumpLoop(-1);
    expect(loop()).toEqual({ startBeat: 128, endBeat: 192 });
    actions.lastLoop();
    expect(loop()).toEqual({ startBeat: 192, endBeat: 256 });
    actions.lastLoop();
    expect(loop()).toEqual({ startBeat: 128, endBeat: 192 });
  });

  it("keeps each song as it was left: its loop, view, shift and start mark", async () => {
    const { plugin, state, actions } = start("six-stems");
    plugin.advance(0);
    await until(() => !!state().loaded && Object.keys(state().songs).length === 2, "the songs");
    actions.setLoopRegion({ startBeat: 64, endBeat: 80 });
    actions.setOptions({ shift: 2 });
    const view = state().options.view;
    actions.selectSong("song-night-shift");
    expect(state().options).toMatchObject({ songId: "song-night-shift", loop: false, loopRegion: null, view: null, shift: null, sendRange: "song" });
    actions.cue(40);
    actions.selectSong("song-chord-memory");
    expect(state().options).toMatchObject({ loop: true, loopRegion: { startBeat: 64, endBeat: 80 }, view, shift: 2, sendRange: "loop" });
    actions.selectSong("song-night-shift");
    expect(startMark(state())).toBe(40);
  });

  it("STOP stops the last song while the one just picked is on screen", async () => {
    const { plugin, state, of, actions } = start("six-stems", { render: 10_000 });
    plugin.advance(0);
    await until(() => state().plugin?.player?.status === "playing" && Object.keys(state().songs).length === 2, "the stems playing");
    actions.selectSong("song-night-shift");
    actions.togglePlay();
    expect(of("stems.stop")).toHaveLength(1);
  });

  it("taking the song on screen off the row shows the next one ready", async () => {
    const { plugin, state, engine, actions } = start("six-stems");
    plugin.advance(0);
    await until(() => state().jobs.status === "ok" && Object.keys(state().songs).length === 2, "the row");
    const job = (state().jobs as { value: { id: string; songId: string | null }[] }).value.find((j) => j.songId === "song-chord-memory")!;
    await actions.removeJob(job.id);
    expect(state().options.songId).toBe("song-night-shift");
    expect(engine("DELETE", /^\/jobs\//)).toHaveLength(1);
  });

  it("TEMPO on SONG still plays at Live's tempo, and the send sets Live's; the Standalone plays at the song's", async () => {
    const live = start("stopped");
    live.plugin.advance(0);
    await until(() => !!live.state().loaded, "the load");
    expect(setsLiveTo(live.state())).toBeNull();
    live.actions.setOptions({ tempoTarget: "song" });
    expect([playBpmOf(live.state()), setsLiveTo(live.state())]).toEqual([124, 123.62]);
    await live.actions.sendToLive();
    expect(live.engine("POST", /\/send$/)[0]?.body).toMatchObject({ bpm: 123.62, tempo: "song" });

    const alone = start("stopped", {}, { hostless: true });
    alone.plugin.advance(0);
    await until(() => !!alone.state().loaded, "the load");
    alone.actions.setOptions({ tempoTarget: "song" });
    expect(playBpmOf(alone.state())).toBe(123.62);
  });

  it("says whether the stems sit on Live's grid in one word, and RETRY renders again after a failure", async () => {
    const none = start("first-run");
    none.plugin.advance(0);
    await until(() => none.state().hydrated, "hydration");
    expect(lockStatus(none.state()).word).toBe("NO SONG");
    expect(dragSource(none.state())).toEqual({ status: "none", why: "song" });

    const { plugin, state, engine, actions } = start("ready");
    plugin.advance(0);
    await until(() => state().render.status === "done", "the render");
    expect(lockStatus(state())).toMatchObject({ word: "LOCKED", tone: "ok", busy: false, error: null });
    const fail = { status: 500, error: "Disk full.", fix: "Free some space." };
    plugin.engine.world.renderFailure = fail;
    actions.setOptions({ shift: 1 });
    await until(() => state().render.status === "failed", "the failure");
    expect(lockStatus(state())).toMatchObject({ word: "FAILED", tone: "bad", busy: false, error: "Disk full. Free some space." });
    plugin.engine.world.renderFailure = null;
    actions.retryRender();
    expect(lockStatus(state())).toMatchObject({ word: "RENDERING", busy: true });
    await until(() => state().render.status === "done", "the render again");
    expect(state().loaded?.render.shift).toBe(1);
    expect(engine("POST", /\/render$/)).toHaveLength(3);
  });

  /** Both songs of the six-stems scene in, the 6-stem one (Chord Memory) loaded. */
  async function twoSongs(pace: Partial<Pace> = {}) {
    const it = start("six-stems", pace);
    it.plugin.advance(0);
    await until(() => !!it.state().loaded && Object.keys(it.state().songs).length === 2, "the songs");
    return { ...it, inPlugin: () => it.plugin.inspect().state.player };
  }
  const CHORD = "song-chord-memory";
  const NIGHT = "song-night-shift";

  it("back to a song while the next one still loads: the plugin gets the first one again, and PLAY waits for it", async () => {
    const { plugin, state, of, actions, inPlugin } = await twoSongs();
    let release = () => {};
    plugin.loads.hold = new Promise<void>((resolve) => (release = resolve));
    actions.selectSong(NIGHT);
    await until(() => inPlugin()?.songId === NIGHT, "the next song's load");
    plugin.loads.hold = null;
    actions.selectSong(CHORD);
    actions.togglePlay();
    expect(of("stems.play")).toHaveLength(0);
    await until(() => inPlugin()?.songId === CHORD && !inPlugin()?.loading, "the first song again");
    release();
    await until(() => lockStatus(state()).word === "LOCKED", "LOCKED");
    expect(state().loaded?.songId).toBe(CHORD);
  });

  it("a tempo that goes and comes back while its render loads: the plugin ends on the render the row says", async () => {
    const { plugin, state } = start("stopped");
    plugin.advance(0);
    await until(() => lockStatus(state()).word === "LOCKED", "the first render");
    const first = state().loaded?.render.id;
    const tempo = (bpm: number) => {
      plugin.setHost({ bpm });
      plugin.advance(0);
    };
    let release = () => {};
    plugin.loads.hold = new Promise<void>((resolve) => (release = resolve));
    tempo(125);
    await until(() => plugin.inspect().state.player?.renderId !== first, "the load at 125");
    plugin.loads.hold = null;
    tempo(124);
    await until(() => plugin.inspect().state.player?.renderId === first, "the render at 124 again");
    release();
    await until(() => lockStatus(state()).word === "LOCKED", "LOCKED");
  });

  it("songs clicked on the way to another render nothing; one heard before comes back at once", async () => {
    const { state, engine, actions } = await twoSongs({ render: 80 });
    const renders = () => engine("POST", /\/render$/).length;
    const before = renders();
    actions.selectSong(NIGHT);
    actions.selectSong(CHORD);
    actions.selectSong(NIGHT);
    await until(() => state().loaded?.songId === NIGHT, "the song picked last");
    expect(renders()).toBe(before + 1);
    actions.selectSong(CHORD);
    expect(state().render.status).toBe("rendering");
  });

  it("RETRY loads the render again when the plugin could not read it", async () => {
    const { plugin, state, of, actions } = start("stopped");
    plugin.loads.failure = "vocals.wav cannot be read.";
    plugin.advance(0);
    await until(() => lockStatus(state()).word === "FAILED", "the failure");
    plugin.loads.failure = null;
    actions.retryRender();
    await until(() => lockStatus(state()).word === "LOCKED", "the load again");
    expect(of("stems.load")).toHaveLength(2);
  });

  it("a solo on a stem the next song lacks does not silence it, and is there again on the way back", async () => {
    const { plugin, state, actions, inPlugin } = await twoSongs();
    actions.toggleSolo("piano");
    actions.selectSong(NIGHT);
    await until(() => state().loaded?.songId === NIGHT, "the 4-stem song");
    expect(soloOf(state())).toEqual([]);
    expect(Object.values(inPlugin()!.mix).some((m) => m.solo)).toBe(false);
    actions.selectSong(CHORD);
    await until(() => state().loaded?.songId === CHORD, "the 6-stem song");
    expect(soloOf(state())).toEqual(["piano"]);
    expect(plugin.inspect().state.player?.mix.piano?.solo).toBe(true);
  });

  it("SEND stays on what each song was left with, not on what its loop would say", async () => {
    const { state, actions } = await twoSongs();
    actions.setLoopRegion({ startBeat: 64, endBeat: 80 });
    actions.setOptions({ sendRange: "song" });
    actions.selectSong(NIGHT);
    actions.selectSong(CHORD);
    expect(state().options).toMatchObject({ loop: true, sendRange: "song" });
  });

  it("the loop is cut when the pointer reaches a way out, not at each change of it", async () => {
    const { plugin, state, engine, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    const cuts = () => engine("POST", /\/clips$/).length;
    for (const dir of [1, 1, -1, -1] as const) actions.jumpLoop(dir);
    await new Promise((r) => setTimeout(r, 60));
    expect([cuts(), dragSource(state()).status]).toEqual([0, "uncut"]);
    actions.reach(true);
    await until(() => dragSource(state()).status === "ready", "the cut");
    actions.reach(false);
    expect([cuts(), dragSource(state()).status]).toEqual([1, "ready"]);
    actions.jumpLoop(1);
    actions.reach(true);
    actions.reach(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(cuts()).toBe(1);
  });

  it("the drag strip shows a loop's chips before it is cut, without their files, and with them after", async () => {
    const { plugin, state, of, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    const chips = () => of("drag.set").at(-1)!.items.map((i) => [i.label, typeof i.file]);
    expect(chips()).toEqual([["VOCALS · 33–48", "object"], ["DRUMS · 33–48", "object"], ["BASS · 33–48", "object"], ["OTHER · 33–48", "object"]]);
    actions.reach(true);
    await until(() => dragSource(state()).status === "ready", "the cut");
    expect(chips()).toEqual([["VOCALS · 33–48", "string"], ["DRUMS · 33–48", "string"], ["BASS · 33–48", "string"], ["OTHER · 33–48", "string"]]);
  });

  it("a press that comes before the cut (no move of the mouse was heard) drags as soon as it is there, unless let go or on another loop", async () => {
    const { plugin, state, of, actions } = start("ready");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    const cut = () => until(() => dragSource(state()).status === "ready", "the cut");
    actions.drag();
    expect(of("drag.start")).toHaveLength(0);
    await cut();
    expect(of("drag.start").map((d) => d.files.length)).toEqual([4]);
    actions.jumpLoop(1);
    actions.dragStem("bass");
    await cut();
    expect(of("drag.start").at(-1)?.files).toEqual([expect.stringMatching(/clips\/.*\/bass\.wav$/)]);
    actions.jumpLoop(1);
    let release = () => {};
    plugin.engine.world.clipHold = new Promise<void>((resolve) => (release = resolve));
    actions.drag();
    await until(() => dragSource(state()).status === "cutting", "the cut to start");
    actions.letGo();
    release();
    await cut();
    expect(of("drag.start")).toHaveLength(2);
    // Pressed on one loop, then another drawn: the press was for the first.
    plugin.engine.world.clipHold = null;
    actions.jumpLoop(1);
    actions.drag();
    actions.jumpLoop(1);
    actions.reach(true);
    await cut();
    expect(of("drag.start")).toHaveLength(2);
  });

  it("÷2 and ×2 on the tempo keep the loop, the loop before, the start and the view on the same music", async () => {
    const { plugin, state, actions } = start("stopped");
    plugin.advance(0);
    await until(() => !!state().loaded, "the load");
    actions.setLoopRegion({ startBeat: 704, endBeat: 760 });
    actions.setOptions({ view: { startBeat: 640, beats: 128 } });
    const lastBar = songOf(state())!.analysis.bars;
    await actions.fixGrid("halve");
    expect(songOf(state())!.analysis.bars).toBeLessThan(lastBar);
    expect(state().options).toMatchObject({ loop: true, loopRegion: { startBeat: 352, endBeat: 380 }, view: { startBeat: 320, beats: 64 } });
    expect(state().lastLoop).toEqual({ startBeat: 64, endBeat: 96 });
    expect(state().loaded).toBeNull();
    await until(() => !!state().loaded, "the render on the new grid");
    await actions.fixGrid("double");
    expect(state().options.loopRegion).toEqual({ startBeat: 704, endBeat: 760 });
  });

  it("an answer that comes after another song was picked changes the song it is about", async () => {
    const { state, actions } = await twoSongs();
    actions.setLoopRegion({ startBeat: 64, endBeat: 80 });
    actions.setOptions({ shift: 2 });
    const key = actions.fixKey({ root: 4, mode: "minor" });
    actions.selectSong(NIGHT);
    actions.setOptions({ shift: -3 });
    await key;
    expect(state().options.shift).toBe(-3);
    expect(state().options.kept[CHORD]?.shift).toBeNull();
    actions.selectSong(CHORD);
    const grid = actions.fixGrid("halve");
    actions.selectSong(NIGHT);
    await grid;
    actions.selectSong(CHORD);
    expect(state().options.loopRegion).toEqual({ startBeat: 32, endBeat: 40 });
  });

  it("a song picked before its data is in shows when it comes, and the one on screen stays until then", async () => {
    const { controller, state, actions } = await twoSongs();
    controller.store.set((s) => ({ songs: Object.fromEntries(Object.entries(s.songs).filter(([id]) => id !== NIGHT)) }));
    actions.selectSong(NIGHT);
    expect(state().options.songId).toBe(CHORD);
    await until(() => state().options.songId === NIGHT, "the song picked");
    expect(songOf(state())?.id).toBe(NIGHT);
  });
});
