// The mock StemPlayer: what plugin/src's StemPlayer does with stems.load, stems.play, stems.stop,
// stems.mix, stems.loop and stems.follow, in beats instead of samples. Its launch, position and follow
// rules are shared/golden/launch.json's (docs/design.md § In-plugin playback), run by src/golden.test.ts.

import type { Command, LaunchQuantize, PlayerState, StemId, StemMix } from "@shared/contract";

/** A beat this close to a boundary counts as on it. */
const ON_BOUNDARY = 1e-6;

/**
 * The host beat an armed start sounds at: `now` the beat itself, `beat` the next whole beat, `bar` the
 * next bar line (bars of `beatsPerBar` beats from ppq 0). Live's pre-roll (a negative ppq) launches at
 * 0 or later.
 */
export function launchBeat(ppq: number, launch: LaunchQuantize, beatsPerBar: number): number {
  const at = launch === "now" ? ppq : launch === "beat" ? Math.ceil(ppq - ON_BOUNDARY) : Math.ceil((ppq - ON_BOUNDARY) / beatsPerBar) * beatsPerBar;
  return Math.max(0, at);
}

/**
 * The song beat heard at `hostBeat` after a start at host beat `launchAt` from song beat `fromBeat`,
 * or null before it. With a loop, a beat at or past its end wraps back into it.
 */
export function songBeatAt(hostBeat: number, launchAt: number, fromBeat: number, loop: { startBeat: number; endBeat: number } | null): number | null {
  if (hostBeat < launchAt) return null;
  const beat = fromBeat + (hostBeat - launchAt);
  if (!loop || beat < loop.endBeat) return beat;
  const length = loop.endBeat - loop.startBeat;
  if (length <= 0) return loop.startBeat;
  return loop.startBeat + ((((beat - loop.startBeat) % length) + length) % length);
}

/**
 * FOLLOW LIVE: after the host started in the bar that starts at `barStartPpq`, host beat `ppq` plays
 * song beat fromBeat + (ppq - barStartPpq): on its first playing sample (so a start from a bar line
 * plays the start mark, and the bar phase always matches the host's) and wherever the host goes after,
 * before the start point too (Live's loop brace or a jump back plays the earlier bars). With a loop it
 * wraps as songBeatAt does.
 */
export function followBeat(ppq: number, barStartPpq: number, fromBeat: number, loop: { startBeat: number; endBeat: number } | null): number {
  return songBeatAt(ppq, ppq, fromBeat + (ppq - barStartPpq), loop) as number;
}

const FRESH_MIX: StemMix = { mute: false, solo: false, gainDb: 0 };

type Load = Extract<Command, { type: "stems.load" }>;

export type MockPlayer = {
  state(): PlayerState | null;
  load(cmd: Load): void;
  /** The files have been read: the player can sound; with `error`, they could not be. */
  loaded(renderId: string, error?: string): void;
  unload(): void;
  play(fromBeat: number, launch: LaunchQuantize, hostBeat: number, beatsPerBar: number): void;
  stop(): void;
  mix(stem: StemId, change: Partial<StemMix>): void;
  loop(loop: PlayerState["loop"]): void;
  /** The host moved to `hostBeat` at `hostBpm`: arms turn into playing, and the song beat heard now. */
  tick(hostBeat: number, hostBpm: number): number | null;
  /** The host started: a start running on the internal clock re-arms on the host's next bar. */
  rearm(hostBeat: number, beatsPerBar: number): void;
  /** stems.follow: kept through loads and unloads, as the plugin keeps it with the Live set. */
  follow(follow: PlayerState["follow"]): void;
  /** The latest stems.follow. */
  following(): PlayerState["follow"];
  /** The host started with FOLLOW LIVE on, in the bar that starts at `barStartPpq`: the stems sound at once, at followBeat, whatever played before. */
  followStart(barStartPpq: number): void;
};

/**
 * `onChange` hears every change of the PlayerState, as st_state would carry it. As the plugin does,
 * the state's songId..stems name the latest stems.load while the previous render plays on until the
 * new one is read (a swap at the same song beat), and an armed start lets what plays go on until its
 * boundary.
 */
export function createMockPlayer(onChange: () => void): MockPlayer {
  let player: PlayerState | null = null;
  /**
   * The start that sounds now, and the one armed to take over at its boundary. `follow`: a FOLLOW LIVE
   * start, `launchAt` the host's bar line: every host beat plays its song beat (followBeat), none is silent.
   */
  let current: { launchAt: number; fromBeat: number; follow?: true } | null = null;
  let next: { launchAt: number; fromBeat: number } | null = null;
  let follow: PlayerState["follow"] = null;
  /** Every stem the UI ever mixed, of this render or not, as the plugin keeps it. */
  let mixed: PlayerState["mix"] = {};
  const set = (state: PlayerState | null) => {
    player = state;
    onChange();
  };

  return {
    state: () => player,
    load(cmd) {
      // A load keeps the transport, the loop and the mix, the solo of a stem it does not have included.
      mixed = { ...Object.fromEntries(cmd.files.map((f) => [f.stem, FRESH_MIX])), ...mixed };
      set({
        songId: cmd.songId,
        renderId: cmd.renderId,
        bpm: cmd.bpm,
        firstBeat: cmd.firstBeat,
        stems: cmd.files.map((f) => f.stem),
        loading: true,
        status: player?.status ?? "stopped",
        launch: player?.launch ?? "bar",
        loop: player?.loop ?? null,
        follow,
        mix: mixed,
        speed: 1,
        error: null,
      });
    },
    loaded(renderId, error) {
      if (player?.renderId === renderId && player.loading) set({ ...player, loading: false, error: error ?? null });
    },
    unload: () => {
      current = next = null;
      set(null);
    },
    play(from, launch, hostBeat, beatsPerBar) {
      if (!player) return;
      const start = { launchAt: launchBeat(hostBeat, launch, beatsPerBar), fromBeat: from };
      if (start.launchAt <= hostBeat) {
        current = start;
        next = null;
        set({ ...player, status: "playing", launch });
      } else {
        if (player.status !== "playing") current = null;
        next = start;
        set({ ...player, status: "armed", launch });
      }
    },
    stop() {
      current = next = null;
      if (player && player.status !== "stopped") set({ ...player, status: "stopped" });
    },
    mix(stem, change) {
      if (!player) return;
      mixed = { ...mixed, [stem]: { ...(mixed[stem] ?? FRESH_MIX), ...change } };
      set({ ...player, mix: mixed });
    },
    loop(loop) {
      if (player) set({ ...player, loop });
    },
    tick(hostBeat, hostBpm) {
      if (!player) return null;
      const speed = Math.round((hostBpm / player.bpm) * 10000) / 10000;
      if (speed !== player.speed) set({ ...player, speed });
      if (player.status === "armed" && next && hostBeat >= next.launchAt) {
        current = next;
        next = null;
        set({ ...player, status: "playing" });
      }
      if (player.status === "stopped" || !current) return null;
      if (current.follow) return followBeat(hostBeat, current.launchAt, current.fromBeat, player.loop);
      return songBeatAt(hostBeat, current.launchAt, current.fromBeat, player.loop);
    },
    follow(f) {
      follow = f;
      if (player) set({ ...player, follow });
    },
    following: () => follow,
    followStart(barStartPpq) {
      if (!player || !follow) return;
      current = { launchAt: barStartPpq, fromBeat: follow.fromBeat, follow: true };
      next = null;
      set({ ...player, status: "playing" });
    },
    rearm(hostBeat, beatsPerBar) {
      if (!player || player.status === "stopped") return;
      const from = next?.fromBeat ?? current?.fromBeat ?? 0;
      const start = { launchAt: launchBeat(hostBeat, "bar", beatsPerBar), fromBeat: from };
      current = null;
      if (start.launchAt <= hostBeat) {
        current = start;
        set({ ...player, status: "playing" });
      } else {
        next = start;
        set({ ...player, status: "armed" });
      }
    },
  };
}
