"""The real end-to-end run: download, separation (fast and best), analysis, render at 124 BPM in C minor, through
the engine's own routes (in process). Prints BPM, drift, key and confidence, GRID CHECK and timings, and writes
engine/e2e/out/report.json. Everything it makes stays in engine/e2e/out/ (git-ignored): the home folder, the
models, the songs. Live is never touched (no bridge).

    uv run --directory engine python e2e/run.py <youtube-url> [--qualities fast,best] [--layout 4]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

OUT = Path(__file__).resolve().parent / "out"
os.environ["STEMISTA_HOME"] = str(OUT / "home")
os.environ["STEMISTA_MODELS"] = str(OUT / "models")
os.environ["STEMISTA_PROVIDER"] = "real"

import numpy as np  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from stemista_engine import audio, key as keylib, tool  # noqa: E402
from stemista_engine.bridge import BridgeClient  # noqa: E402
from stemista_engine.engine import Engine  # noqa: E402
from stemista_engine.grid import BEATS_PER_BAR  # noqa: E402
from stemista_engine.models import Key, Song  # noqa: E402
from stemista_engine.paths import default_paths  # noqa: E402
from stemista_engine.pipeline import lag  # noqa: E402
from stemista_engine.providers.real import RealProvider  # noqa: E402
from stemista_engine.render import measure_locked  # noqa: E402
from stemista_engine.server import create_app  # noqa: E402

TARGET = Key(root=0, mode="minor")  # C minor
BPM = 124.0


def wait_job(c: TestClient, job_id: str, timeout: float = 3600) -> tuple[dict, dict[str, float]]:
    """The finished job and the seconds spent in each state, printing every state change."""
    t0 = time.monotonic()
    times: dict[str, float] = {}
    state, since, last_print = None, t0, 0.0
    while time.monotonic() - t0 < timeout:
        job = next(j for j in c.get("/jobs").json()["jobs"] if j["id"] == job_id)
        now = time.monotonic()
        if job["state"] != state:
            if state is not None:
                times[state] = round(now - since, 1)
            state, since = job["state"], now
            print(f"  {now - t0:7.1f} s  {state}" + (f"  {job['title']}" if job["title"] else ""), flush=True)
        elif now - last_print > 15:
            print(f"  {now - t0:7.1f} s  {state} {job['progress']:.0%}", flush=True)
            last_print = now
        if state in ("ready", "failed", "canceled"):
            return job, times
        time.sleep(0.5)
    raise TimeoutError(job_id)


def alignment(song: Song) -> dict:
    src, sr = audio.read(song.source)
    total = np.sum([audio.read(s.file)[0] for s in song.stems], axis=0)
    residual = total - src
    return {"lagSamples": lag(src, total, sr),
            "sumErrorDb": round(float(10 * np.log10(np.mean(residual ** 2) / np.mean(src ** 2) + 1e-12)), 1),
            "sameLength": all(audio.info(s.file)[0] == audio.info(song.source)[0] for s in song.stems)}


def locked_stats(engine: Engine, song: Song, render: dict) -> dict:
    """Every tracked beat's drum hit against the render's grid, not only the worst bar's."""
    grid = engine.songs.state(song).grid()
    drums = next(f["file"] for f in render["files"] if f["stem"] == "drums")
    rendered, sr = audio.read(drums)
    source = audio.read(next(s.file for s in song.stems if s.stem == "drums"))[0]
    pre = grid.pre_bars * BEATS_PER_BAR
    period = 60.0 / render["bpm"]
    per_bar, worst = measure_locked(source, rendered, sr, grid, lambda k: (k + pre) * period)
    errors = np.array([abs(v) for row in per_bar.values() for v in row if v is not None])
    beats = sum(len(row) for row in per_bar.values())
    if errors.size == 0:
        return {"beats": beats, "measured": 0}
    return {"beats": beats, "measured": int(errors.size), "medianMs": round(float(np.median(errors)), 2),
            "p95Ms": round(float(np.percentile(errors, 95)), 2), "maxMs": round(float(errors.max()), 2),
            "within1ms": round(float(np.mean(errors <= 1.0)), 3), "within5ms": round(float(np.mean(errors <= 5.0)), 3)}


def snapped_share(engine: Engine, song: Song) -> dict:
    """How far the final beats lie from the tracker's (the stray fix and the snap to the drums)."""
    state = engine.songs.state(song)
    raw = np.sort(np.array(state.beats))
    final = np.array(song.analysis.beats)
    if raw.size == 0 or final.size == 0:
        return {}
    moved = np.array([np.min(np.abs(raw - b)) for b in final]) * 1000
    onsets = np.array(state.onsets)
    on_hit = np.array([np.min(np.abs(onsets - b)) < 0.0005 for b in final]) if onsets.size else np.zeros(len(final))
    return {"rawBeats": int(raw.size), "beats": int(final.size), "onDrumHit": round(float(np.mean(on_hit)), 3),
            "movedMedianMs": round(float(np.median(moved)), 2), "movedP95Ms": round(float(np.percentile(moved, 95)), 2),
            "movedMaxMs": round(float(moved.max()), 2), "drumOnsets": int(onsets.size)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--qualities", default="fast,best")
    parser.add_argument("--layout", type=int, default=4, choices=(4, 6))
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    tool.build(quiet=True)
    engine = Engine(paths=default_paths(), provider=RealProvider(), bridge=BridgeClient(port=None, libraries=lambda: []))
    report: dict = {"url": args.url, "layout": args.layout, "runs": []}
    with TestClient(create_app(engine)) as c:
        for quality in args.qualities.split(","):
            c.put("/settings", json={"layout": args.layout, "quality": quality, "stemsFolder": "~/Music/Stemista"})
            health = c.get("/health").json()
            print(f"\n== {quality} (layout {args.layout}); models missing before: {health['models']['missing']}")
            t0 = time.monotonic()
            job = c.post("/jobs", json={"text": args.url, "layout": args.layout, "quality": quality}).json()["jobs"][0]
            job, times = wait_job(c, job["id"])
            total = round(time.monotonic() - t0, 1)
            run: dict = {"quality": quality, "state": job["state"], "error": job["error"], "seconds": times,
                         "totalSec": total}
            report["runs"].append(run)
            if job["state"] != "ready":
                print(f"  FAILED: {job['error']}")
                continue
            song = Song.model_validate(c.get(f"/songs/{job['songId']}").json())
            a = song.analysis
            k = a.key
            shift = keylib.shift(k.key, TARGET)
            print(f"  title     {song.title} ({song.duration_sec:.1f} s), split {song.split_sec:.1f} s")
            print(f"  tempo     {a.bpm:.2f} BPM, drift {a.drift_bpm:.2f} BPM, first downbeat {a.first_downbeat_sec:.3f} s, "
                  f"preBars {a.pre_bars}, bars {a.bars}, grid confidence {a.grid_confidence:.2f}")
            print(f"  key       {keylib.label(k.key)} ({k.camelot}), strength {k.strength:.3f}, {k.confidence}; "
                  f"alternative {keylib.label(k.alternative.key) if k.alternative else '-'}; votes "
                  + ", ".join(f"{v.stem} {keylib.label(v.key)} {v.strength:.2f}" for v in k.votes))
            align = alignment(song)
            snap = snapped_share(engine, song)
            print(f"  stems     lag {align['lagSamples']} samples, sum - source {align['sumErrorDb']} dB, "
                  f"same length {align['sameLength']}; beats: {snap}")
            renders = {}
            for name, bpm in (("124", BPM), ("song", a.bpm)):
                body = {"bpm": bpm, "shift": shift, "method": "print", "formant": True, "pitchDrums": False,
                        "stems": [s.stem for s in song.stems]}
                r0 = time.monotonic()
                render = c.post(f"/songs/{song.id}/render", json=body).json()
                elapsed = round(time.monotonic() - r0, 1)
                stats = locked_stats(engine, song, render)
                gc = render["gridCheck"]
                print(f"  render {name:>4} at {render['bpm']:.2f} BPM, shift {shift:+d} -> C MIN: {elapsed:.1f} s; "
                      f"GRID CHECK bar {gc['bar']}: unlocked {gc['unlockedMs']} ms, locked {gc['lockedMs']} ms, "
                      f"max locked {gc['maxLockedMs']} ms")
                print(f"              every beat: {stats}")
                renders[name] = {"bpm": render["bpm"], "shift": shift, "renderSec": elapsed, "gridCheck": gc,
                                 "lockedAllBeats": stats, "id": render["id"]}
            run.update({"title": song.title, "durationSec": song.duration_sec, "splitSec": song.split_sec,
                        "bpm": a.bpm, "driftBpm": a.drift_bpm, "firstDownbeatSec": a.first_downbeat_sec,
                        "preBars": a.pre_bars, "bars": a.bars, "gridConfidence": a.grid_confidence,
                        "key": {"label": keylib.label(k.key), "camelot": k.camelot, "strength": k.strength,
                                "confidence": k.confidence,
                                "alternative": keylib.label(k.alternative.key) if k.alternative else None,
                                "votes": {v.stem: f"{keylib.label(v.key)} {v.strength:.2f}" for v in k.votes}},
                        "alignment": align, "snap": snap, "renders": renders})
        report["modelsAfter"] = c.get("/health").json()["models"]
    (OUT / "report.json").write_text(json.dumps(report, indent=2))
    print(f"\nreport: {OUT / 'report.json'}")
    return 0 if all(r["state"] == "ready" for r in report["runs"]) else 1


if __name__ == "__main__":
    sys.exit(main())
