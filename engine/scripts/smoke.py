"""The real chain on this machine, end to end and without downloading a song: a 20 s song synthesized in code goes
through the engine's job queue (separation in FAST mode with HT-Demucs, beats with Beat This!, the key) and a render
(stemista-render puts the song's tempo map on a straight 124 BPM grid, two semitones up). Everything lives under a
temporary STEMISTA_HOME whose path has a space and letters outside ASCII and outside Windows-1252, and the song's
title has the characters Windows forbids in a folder name, as a user's home and a YouTube title can.

    python engine/scripts/smoke.py [--home <folder>] [--keep]

The models come from STEMISTA_MODELS when it is set (the Windows CI caches them there), else the first run downloads
them into the temporary home. Nothing else reaches the network, and no bridge: the engine runs without one. It does
not turn on Python's UTF-8 mode, as the plug-in does not when it starts the engine. Prints each stage's time and a
last JSON line with the timings; exits 1 when a stage fails or gives a wrong result. The installer CI runs it with
the installed engine's Python.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

TITLE = 'Smoke test: Łódź <dub> "mix" | why? *. '
SECONDS = 20.0
BPM = 124.0
SHIFT = 2
failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(("PASS " if ok else "FAIL ") + name + (f": {detail}" if detail else ""), flush=True)
    if not ok:
        failures.append(name)


def main() -> int:
    # A console in a legacy code page must not stop the run over a path it cannot print.
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--home", help="the STEMISTA_HOME to use (default: a new temporary folder)")
    parser.add_argument("--keep", action="store_true", help="keep the temporary home")
    args = parser.parse_args()

    scratch = None
    if args.home:
        home = Path(args.home).resolve()  # the engine ignores a STEMISTA_HOME that is not absolute
    else:
        scratch = Path(tempfile.mkdtemp(prefix="stemista-smoke-"))
        home = scratch / "José Łódź"
    home.mkdir(parents=True, exist_ok=True)
    os.environ["STEMISTA_HOME"] = str(home)
    os.environ.pop("STEMISTA_PROVIDER", None)
    print(f"home: {home}")
    print(f"python: {sys.executable} {sys.version.split()[0]} on {sys.platform}, UTF-8 mode {sys.flags.utf8_mode}")
    try:
        return run(home)
    finally:
        if scratch is not None and not args.keep:
            shutil.rmtree(scratch, ignore_errors=True)


def run(home: Path) -> int:
    # The engine reads STEMISTA_HOME when it builds its paths, so it is imported once that is set.
    import numpy as np

    from stemista_engine import audio
    from stemista_engine.bridge import BridgeClient
    from stemista_engine.engine import Engine
    from stemista_engine.key import label
    from stemista_engine.models import Key, RenderRequest
    from stemista_engine.paths import default_paths
    from stemista_engine.providers.base import Downloaded
    from stemista_engine.providers.real import RealProvider
    from stemista_engine.synth import SR, fake_song
    from stemista_engine.tool import tool_path

    import torch

    timings: dict[str, float] = {}
    song = fake_song(bars=9, seed=11)
    true_bpm = 60.0 / float(np.median(np.diff(song.beats)))
    true_key = Key(root=song.root, mode=song.mode)
    print(f"torch {torch.__version__}, CUDA {'yes' if torch.cuda.is_available() else 'no'}; "
          f"stemista-render: {tool_path()} ({'there' if tool_path().exists() else 'MISSING'})")
    print(f"song: {len(song.mix) / SR:.1f} s at {true_bpm:.1f} BPM in {label(true_key)}, title {TITLE!r}")

    class Synthesized(RealProvider):
        """The real separator and tracker; the download is the synthesized song."""

        def download(self, url: str, work: Path, ctl) -> Downloaded:
            wav = work / "download.wav"
            audio.write(wav, song.mix, SR)
            return Downloaded(wav=wav, title=TITLE, duration=len(song.mix) / SR)

    paths = default_paths()
    print(f"models: {paths.models}")
    engine = Engine(paths=paths, provider=Synthesized(), bridge=BridgeClient(port=None, libraries=lambda: []))
    engine.jobs.start()
    try:
        started = time.monotonic()
        job = engine.jobs.submit([("https://www.youtube.com/watch?v=smoketest01", None)], 4, "fast")[0]
        seen, last = {}, None
        while True:
            job = engine.jobs.get(job.id)
            if job.state != last:
                seen[job.state] = time.monotonic()
                print(f"  {time.monotonic() - started:6.1f} s  {job.state}", flush=True)
                last = job.state
            if job.state in ("ready", "failed", "canceled"):
                break
            if time.monotonic() - started > 3600:
                check("the job ends within an hour", False, job.state)
                return 1
            time.sleep(0.2)
        check("the job is ready", job.state == "ready", job.error or job.state)
        if job.state != "ready":
            return 1
        if "separating" in seen and "analyzing" in seen:
            timings["separation"] = round(seen["analyzing"] - seen["separating"], 1)
            timings["beats_and_key"] = round(seen["ready"] - seen["analyzing"], 1)
        timings["job"] = round(seen["ready"] - started, 1)

        done = engine.songs.get(job.song_id)
        folder = Path(done.folder)
        check("the song has its folder", folder.is_dir() and folder.parent == paths.home / "Music" / "Stemista",
              str(folder))
        frames = audio.info(Path(done.source))[0]
        stems = engine.songs.stems(done)
        check("four stems", sorted(stems) == ["bass", "drums", "other", "vocals"], str(sorted(stems)))
        for name, path in stems.items():
            check(f"{name} is as long as the source", path.is_file() and audio.info(path)[0] == frames, str(path))
        a = done.analysis
        check("the grid's tempo", abs(a.bpm - true_bpm) / true_bpm < 0.03, f"{a.bpm:.2f} BPM, the song is {true_bpm:.2f}")
        check("the key", a.key.detected == true_key,
              f"{label(a.key.detected)} ({a.key.confidence}), the song is {label(true_key)}")

        t0 = time.monotonic()
        req = RenderRequest(bpm=BPM, shift=SHIFT, method="print", formant=True, pitch_drums=False,
                            stems=["vocals", "drums", "bass", "other"])
        _, render = engine.render(done.id, req)
        timings["render"] = round(time.monotonic() - t0, 1)
        want = int(round(render.beats * 60.0 / BPM * audio.SAMPLE_RATE))
        for f in render.files:
            path = Path(f.file)
            got = audio.info(path)[0] if path.is_file() else -1
            check(f"rendered {f.stem}", abs(got - want) <= 1, f"{got} frames, want {want}")
        locked = render.grid_check.max_locked_ms
        check("GRID CHECK after the render", 0 <= locked < 25, f"worst bar {locked:.1f} ms off the grid")
    finally:
        engine.jobs.stop()

    models = paths.models
    size = sum(p.stat().st_size for p in models.rglob("*") if p.is_file()) if models.is_dir() else 0
    print(f"models on disk: {size / 1e6:.0f} MB in {models}")
    print(json.dumps({"smoke": "failed" if failures else "passed", "seconds": timings, "failures": failures}))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
