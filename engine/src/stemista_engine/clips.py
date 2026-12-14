"""SEND = LOOP: song beats [startBeat, endBeat) cut out of a render's files (docs/design.md, "Send to Live").

- "print": a file's sample 0 is song beat render.firstBeat and the file runs at render.bpm, so the cut starts on the
  sample of startBeat and is round((endBeat - startBeat) * 60 / bpm * sr) samples long: whole samples, no fades, so
  Live loops it seamlessly.
- "warp": a file is the source (silence-padded, transposed when the shift moves it) and its markers say where each
  beat plays. The cut runs from the sample at or just before startBeat's time to the one at or just after
  endBeat's; the markers inside it, with one on each end, become the clip's: [beat - startBeat, seconds from the
  cut's first sample], so clip beat 0 is startBeat.

A cut is cached in <song>/clips/<renderId>-<startBeat>-<endBeat>/<stem>.wav, in its render's sample format, so the
same request answers the same files at once. Cuts are never deleted: Live plays a dropped file from where it lies.
"""
from __future__ import annotations

import bisect
import math
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf

from .errors import bad_request, not_found
from .files import replace
from .grid import BEATS_PER_BAR
from .models import BeatRange, Render

EPS = 1e-6
DTYPES = {"FLOAT": "float32", "DOUBLE": "float64"}  # any other subtype is PCM, read as int32: bit for bit either way


@dataclass(frozen=True)
class Cut:
    first: int  # the render file's sample the clip starts on
    frames: int
    markers: list[tuple[float, float]] | None  # "warp": the clip's [beat, seconds]


@dataclass(frozen=True)
class Clips:
    files: dict[str, str]  # stem (or MIX) -> its cut
    beats: float
    markers: list[tuple[float, float]] | None


# -- the range ----------------------------------------------------------------------------------------------------

def check_length(rng: BeatRange) -> None:
    if not (math.isfinite(rng.start_beat) and math.isfinite(rng.end_beat)):
        raise bad_request("The loop's beats are not numbers")
    if rng.end_beat - rng.start_beat < 1 - EPS:
        raise bad_request(f"The loop, beats {rng.start_beat:g} to {rng.end_beat:g}, is shorter than one beat",
                          "Draw a loop of one beat or more.")


def check_range(rng: BeatRange, render: Render) -> None:
    check_length(rng)
    first, end = render.first_beat, render.first_beat + render.beats
    if rng.start_beat < first - EPS or rng.end_beat > end + EPS:
        raise bad_request(f"The loop, beats {rng.start_beat:g} to {rng.end_beat:g}, lies outside the render, beats "
                          f"{first:g} to {end:g}", "Draw the loop inside the song.")


def number(beat: float) -> str:
    """A beat in a folder name: 128, 128.5, -4."""
    text = f"{beat:.6f}".rstrip("0").rstrip(".")
    return "0" if text == "-0" else text


def clip_folder(song_folder: Path, render_id: str, rng: BeatRange) -> Path:
    return song_folder / "clips" / f"{render_id}-{number(rng.start_beat)}-{number(rng.end_beat)}"


def _on_bar(beat: float) -> bool:
    return abs(beat / BEATS_PER_BAR - round(beat / BEATS_PER_BAR)) < EPS


def position(beat: float) -> str:
    """Live's bar.beat of a song beat (beat 0 is 1.1), with Live's sixteenth (bar.beat.sixteenth) off the beat."""
    bar = math.floor(beat / BEATS_PER_BAR + EPS)
    within = beat - bar * BEATS_PER_BAR
    whole = math.floor(within + EPS)
    text = f"{bar + 1}.{whole + 1}"
    if within - whole > EPS:
        text += f".{math.floor((within - whole) * 4 + EPS) + 1}"
    return text


def bars_name(rng: BeatRange) -> str:
    """The range by its bars, as a locator or a scene: "Bars 33-48" (4/4, the bar of startBeat to the bar holding
    endBeat - 1), "Bar 33" for one; off the bar lines Live's positions of its start and end, "33.2-49.1"."""
    if _on_bar(rng.start_beat) and _on_bar(rng.end_beat):
        first = round(rng.start_beat / BEATS_PER_BAR) + 1
        last = round(rng.end_beat / BEATS_PER_BAR)
        return f"Bar {first}" if first == last else f"Bars {first}-{last}"
    return f"{position(rng.start_beat)}-{position(rng.end_beat)}"


# -- where the cut lies -------------------------------------------------------------------------------------------

def print_cut(render: Render, rng: BeatRange, sr: int) -> Cut:
    per_beat = 60.0 / render.bpm * sr
    first = int(round((rng.start_beat - render.first_beat) * per_beat))
    return Cut(first=first, frames=int(round((rng.end_beat - rng.start_beat) * per_beat)), markers=None)


def seconds_at(markers: list[tuple[float, float]], beat: float) -> float:
    """Where `beat` plays by [beat, seconds] markers: on the segment around it, before the first and after the last
    at the tempo of the first and the last segment."""
    i = min(max(bisect.bisect_right([m[0] for m in markers], beat) - 1, 0), len(markers) - 2)
    (b0, s0), (b1, s1) = markers[i], markers[i + 1]
    return s0 + (beat - b0) * (s1 - s0) / (b1 - b0)


def warp_cut(render: Render, rng: BeatRange, sr: int) -> Cut:
    markers = [(float(b), float(s)) for b, s in render.warp_markers or []]
    if len(markers) < 2:
        raise bad_request(f"Render {render.id} has no warp markers to cut by")
    lo, hi = rng.start_beat - render.first_beat, rng.end_beat - render.first_beat
    t0, t1 = seconds_at(markers, lo), seconds_at(markers, hi)
    first = max(0, math.floor(t0 * sr + EPS))
    frames = max(1, math.ceil(t1 * sr - EPS) - first)
    head, length = first / sr, frames / sr
    inside = [(b - lo, s - head) for b, s in markers if lo + EPS < b < hi - EPS]
    clip = [(0.0, t0 - head), *inside, (hi - lo, t1 - head)]

    def within(s: float) -> float:  # rounding never puts a marker before the file's start or past its end
        s = round(s, 6)
        return 0.0 if s <= 0 else min(s, length)
    return Cut(first=first, frames=frames, markers=[(round(b, 6), within(s)) for b, s in clip])


# -- the files ----------------------------------------------------------------------------------------------------

def cut_file(src: Path, dest: Path, first: int, frames: int) -> None:
    """src's samples [first, first + frames), zeros past its end, into dest in src's format; written beside it and
    renamed into place."""
    with sf.SoundFile(str(src)) as f:
        sr, subtype, channels, total = f.samplerate, f.subtype, f.channels, f.frames
        dtype = DTYPES.get(subtype, "int32")
        data = np.zeros((frames, channels), dtype=dtype)
        if first < total:
            f.seek(first)
            got = f.read(min(frames, total - first), dtype=dtype, always_2d=True)
            data[:len(got)] = got
    tmp = dest.with_name(dest.name + ".part.wav")
    sf.write(str(tmp), data, sr, subtype=subtype, format="WAV")
    replace(tmp, dest)


def _fresh(dest: Path, src: Path) -> bool:
    try:
        return dest.stat().st_mtime_ns >= src.stat().st_mtime_ns
    except OSError:
        return False


class Clipper:
    def __init__(self, workers: int = 4):
        self.workers = workers
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def _lock(self, key: str) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(key, threading.Lock())

    def cut(self, song_folder: Path, render: Render, render_folder: Path, rng: BeatRange, names: list[str]) -> Clips:
        """The range of each named file of the render (a stem, or MIX), cut once and then answered from the cache."""
        check_range(rng, render)
        sources = {n: render_folder / f"{n}.wav" for n in names}
        missing = [n for n, p in sources.items() if not p.exists()]
        if missing:
            raise not_found(f"The {', '.join(missing)} file of render {render.id}")
        sr = sf.info(str(sources[names[0]])).samplerate
        where = print_cut(render, rng, sr) if render.method == "print" else warp_cut(render, rng, sr)
        folder = clip_folder(song_folder, render.id, rng)
        with self._lock(str(folder)):
            todo = [n for n in names if not _fresh(folder / f"{n}.wav", sources[n])]
            if todo:
                folder.mkdir(parents=True, exist_ok=True)
                with ThreadPoolExecutor(max_workers=min(self.workers, len(todo))) as pool:
                    list(pool.map(lambda n: cut_file(sources[n], folder / f"{n}.wav", where.first, where.frames), todo))
        return Clips(files={n: str(folder / f"{n}.wav") for n in names}, beats=rng.end_beat - rng.start_beat,
                     markers=where.markers)
