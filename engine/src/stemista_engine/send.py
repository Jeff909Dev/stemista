"""SEND TO LIVE: the start beat and the BridgePlan (docs/design.md, "Send to Live")."""
from __future__ import annotations

import math

from .clips import Clips, bars_name
from .models import (STEM_COLORS, BridgeLive, BridgeLocator, BridgePlan, BridgeTrack, Render, SendRequest, Song)
from .render import MIX

FULL_MIX_COLOR = "#e4e4e7"
LOCATOR_BARS = 16
SONG_BEATS_PER_BAR = 4


def bar_beats(live: BridgeLive) -> float:
    """Live's bar in quarter-note beats."""
    num, den = live.sig
    return num * 4.0 / den if num > 0 and den > 0 else 4.0


EDGE_BEATS = 1e-3


def start_beat(start: str, live: BridgeLive, first_beat: float) -> float:
    """Where the song's bar 1 lands in Live: after the last clip (rounded up to a bar), bar 1 (beat 0), or the
    playhead's bar (rounded down). The clips start `first_beat` (<= 0) earlier, at the pre-bars; when that would be
    before Live's beat 0, the start moves later by whole bars of Live until the pickup fits."""
    bar = bar_beats(live)
    # Live's clip ends and playhead carry float noise (a clip ending on beat 172 reads 172.000006): within
    # EDGE_BEATS of a bar line counts as on it, or AFTER LAST would leave an empty bar.
    if start == "afterLast":
        s = math.ceil((max(0.0, live.last_clip_end) - EDGE_BEATS) / bar) * bar
    elif start == "playhead":
        s = math.floor((max(0.0, live.song_time) + EDGE_BEATS) / bar) * bar
    else:
        s = 0.0
    if s + first_beat < 0:
        s += math.ceil((-first_beat - s) / bar - 1e-9) * bar
    return float(s)


def track_name(stem: str, title: str) -> str:
    return f"{stem.upper()} · {title}"


def plan(song: Song, render: Render, req: SendRequest, live: BridgeLive, mix_file: str | None,
         clips: Clips | None = None) -> tuple[BridgePlan, float]:
    """The plan and the start beat: where song beat range.startBeat (0 without a range) lands in Live. `mix_file`:
    the FULL MIX render when req.full_mix. With req.range, `clips` holds that range cut out of the render's files
    (and the mix's): every clip is the range alone, its first beat on the start beat, with no pickup before it."""
    session = req.target == "session"
    rng = req.range
    if rng is None:
        s = 0.0 if session else start_beat(req.start, live, render.first_beat)
        clip_start, length = s + render.first_beat, render.beats
        files = {f.stem: f.file for f in render.files}
        markers = render.warp_markers
    else:
        if clips is None:
            raise ValueError("a ranged send needs its clips")
        s = 0.0 if session else start_beat(req.start, live, 0.0)
        clip_start, length = s, clips.beats
        files = {f.stem: clips.files[f.stem] for f in render.files}
        mix_file = clips.files.get(MIX) if mix_file else None
        markers = clips.markers
    warp = "markers" if render.method == "warp" else "pin"
    markers = [list(m) for m in markers] if markers is not None and warp == "markers" else None

    def track(name: str, color: str, file: str, muted: bool) -> BridgeTrack:
        return BridgeTrack(name=name, color=color, file=file, muted=muted, start_beat=clip_start,
                           length_beats=length, warp=warp, markers=markers)

    tracks = [track(track_name(stem, song.title), STEM_COLORS[stem], file, False) for stem, file in files.items()]
    if req.full_mix and mix_file:
        tracks.append(track(f"FULL MIX · {song.title}", FULL_MIX_COLOR, mix_file, True))
    locators = []
    if req.locators and not session:
        if rng is not None:
            locators = [BridgeLocator(beat=s, name=bars_name(rng))]
        else:
            bars = song.analysis.bars
            locators = [BridgeLocator(beat=s + b * SONG_BEATS_PER_BAR, name=f"{song.title} · {b + 1}")
                        for b in range(0, bars, LOCATOR_BARS)]
    scene = (song.title if rng is None else f"{song.title} · {bars_name(rng)}") if session else None
    return BridgePlan(target=req.target, tempo=render.bpm if req.tempo == "song" else None, at_selected=req.at_selected,
                      tracks=tracks, locators=locators, scene_name=scene), s
