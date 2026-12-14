"""Writes shared/golden/engine/<Type>.json: one example of each wire type, made by the engine itself on a fake song
(40 bars, A minor, 123.6 BPM drifting), then given a made-up title and a neutral home folder.

    uv run --directory engine python scripts/make_examples.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "tests"))
OUT = HERE.parents[1] / "shared" / "golden" / "engine"
TITLE = "Night Drive (Original Mix)"
VIDEO = "Xq3vT9kLp2A"
SONG_ID = "fcathu8q"  # fixed, so rewriting the examples changes only what the engine changed
JOB_ID = "8729qv8q"


def main() -> None:
    home = Path(tempfile.mkdtemp(prefix="stemista-examples-"))
    os.environ["STEMISTA_HOME"] = str(home)
    from fastapi.testclient import TestClient

    from fake_bridge import FakeBridge
    from stemista_engine import tool
    from stemista_engine.bridge import BridgeClient
    from stemista_engine.engine import Engine
    from stemista_engine.models import EXAMPLES
    from stemista_engine.paths import default_paths
    from stemista_engine.providers.fake import FakeProvider

    tool.build(quiet=True)
    fake = FakeBridge()
    lib = home / "Music" / "Ableton" / "User Library"
    (lib / "Remote Scripts" / "StemistaBridge").mkdir(parents=True)
    engine = Engine(paths=default_paths(), provider=FakeProvider(bars=40, delay=0),
                    bridge=BridgeClient(port=fake.port, libraries=lambda: [lib]))
    from stemista_engine.server import create_app
    with TestClient(create_app(engine)) as c:
        job = c.post("/jobs", json={"text": "https://youtu.be/k09m_groove", "layout": 4, "quality": "fast"}).json()
        engine.jobs.wait_idle(300)
        song = c.get("/songs").json()["songs"][0]
        render = c.post(f"/songs/{song['id']}/render", json={
            "bpm": 124.0, "shift": 3, "method": "print", "formant": True, "pitchDrums": False,
            "stems": ["vocals", "drums", "bass", "other"]}).json()
        clip_request = {"renderId": render["id"], "startBeat": 128.0, "endBeat": 160.0,
                        "stems": ["vocals", "drums", "bass", "other"]}  # bars 33-40: the render holds beats -4 to 168
        clip_set = c.post(f"/songs/{song['id']}/clips", json=clip_request).json()
        sent = c.post(f"/songs/{song['id']}/send", json={
            "bpm": 124.0, "shift": 3, "method": "print", "formant": True, "pitchDrums": False,
            "stems": ["vocals", "drums", "bass", "other"], "target": "arrangement", "start": "afterLast",
            "tempo": "live", "atSelected": True, "fullMix": True, "locators": True}).json()
        health = c.get("/health").json()
        live = c.get("/live").json()
        settings = c.get("/settings").json()
    plan = fake.plans[-1]
    fake.stop()

    running = {**job["jobs"][0], "title": TITLE, "state": "separating", "progress": 0.42, "position": None,
               "createdAt": "2026-12-12T18:04:11.532Z"}
    examples = {
        "Health": health, "LiveState": live, "Settings": settings, "Job": running, "Song": song,
        "Analysis": song["analysis"], "KeyResult": song["analysis"]["key"], "Render": render,
        "GridCheck": render["gridCheck"], "SendResult": sent, "ClipRequest": clip_request, "ClipSet": clip_set,
        "BridgePlan": plan, "BridgeLive": fake.live,
    }
    text = json.dumps(examples)
    text = text.replace(song["id"], SONG_ID).replace(job["jobs"][0]["id"], JOB_ID)
    text = text.replace(song["title"], TITLE).replace("k09m_groove", VIDEO).replace(str(home), "/home/me")
    examples = json.loads(text)
    examples["Song"]["createdAt"] = "2026-12-12T18:06:02.118Z"
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in examples.items():
        EXAMPLES[name].model_validate(data)
        (OUT / f"{name}.json").write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"wrote {OUT / name}.json")


if __name__ == "__main__":
    main()
