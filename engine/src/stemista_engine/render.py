"""Renders: every stem of a song through one time map, at the target tempo and key (docs/design.md, "Tempo lock").

- "print": song beat k sounds at exactly (k + 4 * preBars) * 60 / bpm seconds of the file, so sample 0 is a bar line
  (song beat -4 * preBars) and the pickup sits in the preBars. stemista-render does the stretch, the transpose and
  the formant compensation in one pass, one process per stem, in parallel.
- "warp": the original stems (transposed only when the shift moves them), silence-padded so sample 0 is song beat
  -4 * preBars and the file ends on a bar line, and one warp marker per beat; Live stretches.

Every render is a whole number of bars long, so a Session clip looped over it never drifts.

A render is cached by its parameters and the grid it was made from (renderId), in <song>/renders/<renderId>/, with
its Render in render.json, so that a renderId alone finds it again (POST /songs/{id}/clips). A stem whose own
parameters (tempo, grid, semitones, formant) match one already rendered is linked, not rendered again: a new shift
leaves the drums where they were.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from . import audio, onsets
from .errors import EngineError, bad_request, not_found
from .files import read_json, write_json
from .grid import BEATS_PER_BAR, Grid
from .models import STEM_IDS, GridCheck, Render, RenderRequest, StemFile
from .procs import no_window, runnable
from .tool import tool_path

log = logging.getLogger("stemista.render")
RENDER_VERSION = 3  # bump when the output of a render with the same parameters changes
TOOL_FIX = "Build the render tool: uv run --directory engine python -m stemista_engine.tool build"
MIX = "mix"  # the full mix, rendered like a stem for the FULL MIX track
RENDER_JSON = "render.json"  # the folder's Render, its files every stem it holds
LOCK_WINDOW_S = 0.025  # GRID CHECK takes the drum hit of a beat this close to it (a hit 30 ms behind is not the beat's)
ATTACK_BEFORE_S, ATTACK_AFTER_S = 0.008, 0.020  # a hit's attack is read this far before and after it


def grid_digest(grid: Grid) -> str:
    h = hashlib.sha1()
    h.update(np.round(grid.beats, 6).tobytes())
    h.update(f"{grid.first}:{grid.pre_bars}:{grid.bars}:{grid.duration:.6f}".encode())
    return h.hexdigest()[:16]


def held_files(folder: Path) -> list[StemFile]:
    """Every stem file a render folder holds."""
    return [StemFile(stem=s, file=str(folder / f"{s}.wav")) for s in STEM_IDS if (folder / f"{s}.wav").exists()]


def semitones_for(stem: str, shift: int, pitch_drums: bool) -> int:
    return shift if (stem != "drums" or pitch_drums) else 0


def formant_for(stem: str, req: RenderRequest) -> bool:
    return bool(req.formant and stem == "vocals" and semitones_for(stem, req.shift, req.pitch_drums) != 0)


def time_map(grid: Grid, bpm: float) -> tuple[list[list[float]], float]:
    """The anchors [[source seconds, render seconds], ...] of every song beat from -4 * preBars to the last tracked
    beat, and the render's length in beats (whole bars: preBars + bars)."""
    pre = grid.pre_bars * BEATS_PER_BAR
    period = 60.0 / bpm
    anchors = [[round(grid.time(k), 9), round((k + pre) * period, 9)] for k in range(-pre, grid.last_beat + 1)]
    return anchors, float((grid.pre_bars + grid.bars) * BEATS_PER_BAR)


def warp_pad(grid: Grid) -> float:
    """Seconds of silence before a warp file, so its sample 0 is song beat -4 * preBars."""
    return max(0.0, -grid.time(-grid.pre_bars * BEATS_PER_BAR))


def warp_length(grid: Grid, duration: float, pad_s: float) -> tuple[float, int]:
    """A warp file's length in beats, whole bars (Session loops never drift), and in samples: the source, padded
    with silence after its end until the markers' last segment, extrapolated, reaches that bar line."""
    pre = grid.pre_bars * BEATS_PER_BAR
    end = grid.beat_at(duration) + pre
    beats = float(BEATS_PER_BAR * math.ceil(end / BEATS_PER_BAR - 1e-9))
    frames = int(round((grid.time(beats - pre) + pad_s) * audio.SAMPLE_RATE))
    return beats, max(frames, int(round((pad_s + duration) * audio.SAMPLE_RATE)))


def warp_markers(grid: Grid, pad_s: float) -> list[tuple[float, float]]:
    """Per beat: [song beat - firstBeat, seconds in the warp file]."""
    pre = grid.pre_bars * BEATS_PER_BAR
    return [(float(k + pre), round(grid.time(k) + pad_s, 6)) for k in range(-pre, grid.last_beat + 1)]


def run_tool(map_file: Path, src: Path, dest: Path, semitones: int, formant: bool, timeout: float = 900) -> None:
    tool = tool_path()
    if not runnable(tool):
        raise EngineError("The render tool is not built", TOOL_FIX, 503)
    cmd = [str(tool), str(map_file), str(src), str(dest), "--semitones", str(semitones),
           "--formant", "on" if formant else "off"]
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=timeout, stdin=subprocess.DEVNULL, **no_window())
    except subprocess.TimeoutExpired:
        raise EngineError(f"Rendering {src.name} took more than {timeout:.0f} s", None, 500) from None
    if done.returncode != 0:
        raise EngineError(f"The render tool failed on {src.name}: {done.stderr.strip()[:300]}", TOOL_FIX, 500)


def measure_locked(source_drums: np.ndarray, rendered_drums: np.ndarray | None, sr: int, grid: Grid,
                   grid_time) -> tuple[dict[int, list[float | None]], float]:
    """Per tracked bar, where each beat's drum hit lands against the render's grid line (ms; None for a beat without
    a hit), and the largest |error| of the song.

    A beat's hit is found in the source drums, where onsets read cleanly: the one nearest the beat within
    LOCK_WINDOW_S among the hits as loud as a beat's (not a shaker). Its error in the render is its distance from
    the beat plus how far the render moved the hit's attack off the beat's grid line (`rendered_drums` None: Live's
    warp markers pin the beat, no move). That move is read at the hit's attack (onsets.attack: where its energy
    reaches -6 dB under its peak, where it is heard), in the source around the hit and in the render where the hit
    should be: the faint start of a stretched hit is smeared early by the stretcher, its attack is not. Not
    the faint start of the rise: a phase vocoder smears a kick's first 20 dB 2-3 ms early (pre-echo) while its
    body stays on the line (measured: -0.3 to 0 ms at -6 dB on kicks rendered at 120, 124 and 128 BPM)."""
    src = onsets.energy_envelope(source_drums, sr)
    out = onsets.energy_envelope(rendered_drums, sr) if rendered_drums is not None else None
    times, strengths = onsets.detect(source_drums, sr)
    beats = [grid.time(k) for k in range(len(grid.tracked_bars()) * BEATS_PER_BAR)]
    floor = onsets.beat_loudness(times, strengths, beats) - onsets.BEAT_HIT_DB
    per_bar: dict[int, list[float | None]] = {}
    worst = 0.0
    for b in grid.tracked_bars():
        row: list[float | None] = []
        for j in range(BEATS_PER_BAR):
            k = b * BEATS_PER_BAR + j
            t = grid.time(k)
            hit = onsets.nearest(times, strengths, t, LOCK_WINDOW_S, floor)
            if out is None or hit is None:
                moved = 0.0
            else:  # the same hit's attack, read the same way, in the source and where the render should have it
                ratio = (grid_time(k + 1) - grid_time(k)) / (grid.time(k + 1) - t)
                expected = grid_time(k) + (hit - t) * ratio
                heard_src = onsets.attack(src, sr, hit, ATTACK_BEFORE_S, ATTACK_AFTER_S)
                heard_out = onsets.attack(out, sr, expected, ATTACK_BEFORE_S * ratio, ATTACK_AFTER_S * ratio)
                moved = None if heard_src is None or heard_out is None else \
                    (heard_out - expected) - (heard_src - hit)
            if hit is None or moved is None:
                row.append(None)
                continue
            error = (hit - t + moved) * 1000.0
            row.append(error)
            worst = max(worst, abs(error))
        per_bar[b] = row
    return per_bar, worst


def grid_check(grid: Grid, locked: dict[int, list[float | None]], worst_locked: float) -> GridCheck:
    """The worst bar of the song against a constant grid ("unlocked"), among the bars whose four beats all have a
    drum hit, with its locked errors. Without such a bar, the worst bar overall, whose locked errors are then the
    time map's own placement (0)."""
    bars = list(grid.tracked_bars())
    if not bars:
        return GridCheck(bar=1, unlocked_ms=[0.0] * 4, locked_ms=[0.0] * 4, max_locked_ms=round(worst_locked, 2))
    measurable = [b for b in bars if all(v is not None for v in locked.get(b, [None]))]
    pool = measurable or bars
    bar = max(pool, key=lambda b: max(abs(v) for v in grid.unlocked_ms(b)))
    row = locked.get(bar) if measurable else None
    locked_ms = [round(v, 2) for v in row] if row else [0.0] * 4
    return GridCheck(bar=bar + 1, unlocked_ms=[round(v, 2) for v in grid.unlocked_ms(bar)], locked_ms=locked_ms,
                     max_locked_ms=round(worst_locked, 2))


class Renderer:
    def __init__(self, workers: int | None = None):
        self.workers = workers or max(2, min(6, (os.cpu_count() or 4) // 2))
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def _lock(self, key: str) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(key, threading.Lock())

    @staticmethod
    def render_id(req: RenderRequest, digest: str) -> str:
        params = {"v": RENDER_VERSION, "bpm": round(req.bpm, 2), "shift": req.shift, "method": req.method,
                  "formant": req.formant, "pitchDrums": req.pitch_drums, "grid": digest}
        return hashlib.sha1(json.dumps(params, sort_keys=True).encode()).hexdigest()[:12]

    def folder(self, song_folder: Path, render_id: str) -> Path:
        return song_folder / "renders" / render_id

    def load(self, song_folder: Path, render_id: str) -> Render:
        """A render made before, by its id: what render() answered, its files every stem file the folder holds."""
        if not (render_id.isascii() and render_id.isalnum()):
            raise bad_request(f"Bad renderId {render_id!r}")
        folder = self.folder(song_folder, render_id)
        saved = read_json(folder / RENDER_JSON)
        try:
            render = Render.model_validate(saved) if saved else None
        except ValueError:
            render = None
        if render is None:
            raise not_found(f"Render {render_id}")
        return render.model_copy(update={"files": held_files(folder)})

    def render(self, song_folder: Path, source: Path, stems: dict[str, Path], grid: Grid, req: RenderRequest,
               extra: tuple[str, ...] = ()) -> Render:
        """The render of `req.stems` (+ `extra`, e.g. MIX), making what is missing. Drums are always rendered: GRID
        CHECK measures them."""
        unknown = [s for s in req.stems if s not in stems]
        if unknown:
            raise bad_request(f"The song has no {', '.join(unknown)} stem", "Ask for the song's own stems.")
        bpm = round(req.bpm, 2)
        digest = grid_digest(grid)
        rid = self.render_id(req, digest)
        folder = self.folder(song_folder, rid)
        wanted = [s for s in stems if s in req.stems or s == "drums"] + list(extra)
        sources = {**stems, MIX: source}
        with self._lock(f"{song_folder}:{rid}"):
            folder.mkdir(parents=True, exist_ok=True)
            pre = grid.pre_bars * BEATS_PER_BAR
            if req.method == "print":
                anchors, beats = time_map(grid, bpm)
                frames = int(round(beats * 60.0 / bpm * audio.SAMPLE_RATE))
                markers = None
            else:
                pad_s = round(warp_pad(grid) * audio.SAMPLE_RATE) / audio.SAMPLE_RATE
                duration = audio.info(source)[0] / audio.SAMPLE_RATE
                anchors = [[0.0, pad_s], [duration, pad_s + duration]]
                beats, frames = warp_length(grid, duration, pad_s)
                markers = warp_markers(grid, pad_s)
            map_file = folder / "map.json"
            if not map_file.exists():
                write_json(map_file, {"anchors": anchors, "outputSamples": frames})
            self._make(song_folder, folder, sources, wanted, req, digest, bpm, map_file, frames,
                       anchors[0][1] if req.method == "warp" else 0.0)
            check = self._grid_check(folder, grid, req, bpm, stems, markers)
            render = Render(id=rid, bpm=bpm, shift=req.shift, method=req.method, first_beat=float(-pre), beats=beats,
                            files=held_files(folder), warp_markers=markers, grid_check=check)
            if read_json(folder / RENDER_JSON) != render.dump():
                write_json(folder / RENDER_JSON, render.dump())
        files = [StemFile(stem=s, file=str(folder / f"{s}.wav")) for s in stems if s in req.stems]
        return render.model_copy(update={"files": files})

    # -- making the files ---------------------------------------------------------------------------------------

    def _stem_key(self, digest: str, bpm: float, req: RenderRequest, stem: str) -> str:
        params = [RENDER_VERSION, digest, bpm, req.method, stem, semitones_for(stem, req.shift, req.pitch_drums),
                  formant_for(stem, req)]
        return hashlib.sha1(json.dumps(params).encode()).hexdigest()[:16]

    def _make(self, song_folder: Path, folder: Path, sources: dict[str, Path], wanted: list[str], req: RenderRequest,
              digest: str, bpm: float, map_file: Path, frames: int, head_s: float) -> None:
        """Every wanted file in `folder`, `frames` long; `head_s`: a warp file's silence before the stem."""
        index_file = song_folder / "renders" / "index.json"
        todo = []
        with self._lock(f"{song_folder}:index"):
            index = read_json(index_file, {}) or {}
            for stem in wanted:
                dest = folder / f"{stem}.wav"
                if dest.exists():
                    continue
                key = self._stem_key(digest, bpm, req, stem)
                same = song_folder / "renders" / index[key] if key in index else None
                if same is not None and same.exists():
                    try:
                        os.link(same, dest)
                    except OSError:
                        shutil.copyfile(same, dest)
                    continue
                todo.append((stem, key, dest))
        if not todo:
            return

        def one(item):
            stem, key, dest = item
            semis = semitones_for(stem, req.shift, req.pitch_drums)
            if req.method == "warp" and semis == 0:  # no stretch, no shift: the stem itself between silences
                data, sr = audio.read(sources[stem])
                head = int(round(head_s * sr))
                out = np.zeros((frames, data.shape[1]), np.float32)
                out[head:head + len(data)] = data[:frames - head]
                audio.write(dest, out, sr)
            else:
                run_tool(map_file, sources[stem], dest, semis, formant_for(stem, req))
            return stem, key

        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            done = list(pool.map(one, todo))
        with self._lock(f"{song_folder}:index"):
            index = read_json(index_file, {}) or {}
            for stem, key in done:
                index[key] = f"{folder.name}/{stem}.wav"
            write_json(index_file, index)

    def _grid_check(self, folder: Path, grid: Grid, req: RenderRequest, bpm: float, stems: dict[str, Path],
                    markers) -> GridCheck:
        cached = folder / "gridcheck.json"
        saved = read_json(cached)
        if saved:
            return GridCheck.model_validate(saved)
        pre = grid.pre_bars * BEATS_PER_BAR
        source, sr = audio.read(stems["drums"])
        if req.method == "print":
            period = 60.0 / bpm
            locked, worst = measure_locked(source, audio.read(folder / "drums.wav")[0], sr, grid,
                                           lambda k: (k + pre) * period)
        else:  # Live's markers pin each source beat on its grid line
            locked, worst = measure_locked(source, None, sr, grid, grid.time)
        check = grid_check(grid, locked, worst)
        write_json(cached, check.dump())
        return check
