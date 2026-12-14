"""shared/golden/engine/<Type>.json: one example of each wire type, read by the engine's models here and by the
UI's mock against shared/engine-api.ts. scripts/make_examples.py writes them from a fake song."""
import json
from pathlib import Path

import pytest

from conftest import GOLDEN
from stemista_engine.clips import clip_folder
from stemista_engine.models import EXAMPLES, BeatRange

FOLDER = GOLDEN / "engine"


def test_one_example_per_type():
    assert {p.stem for p in FOLDER.glob("*.json")} == set(EXAMPLES)


@pytest.mark.parametrize("name", sorted(EXAMPLES))
def test_example_matches_its_model(name):
    data = json.loads((FOLDER / f"{name}.json").read_text(encoding="utf-8"))
    model = EXAMPLES[name].model_validate(data)  # extra fields are refused
    assert model.dump() == data  # every field present, camelCase, nothing the model would drop or add


def test_examples_agree_with_each_other():
    load = lambda n: json.loads((FOLDER / f"{n}.json").read_text(encoding="utf-8"))
    song, render, plan = load("Song"), load("Render"), load("BridgePlan")
    assert load("Analysis") == song["analysis"] and load("KeyResult") == song["analysis"]["key"]
    assert load("GridCheck") == render["gridCheck"]
    assert [t["file"] for t in plan["tracks"][:len(render["files"])]] == [f["file"] for f in render["files"]]
    assert plan["tracks"][0]["startBeat"] == load("SendResult")["startBeat"] + render["firstBeat"]


def test_the_clip_examples_cut_the_render_example():
    load = lambda n: json.loads((FOLDER / f"{n}.json").read_text(encoding="utf-8"))
    song, render, ask, clip = load("Song"), load("Render"), load("ClipRequest"), load("ClipSet")
    assert ask["renderId"] == clip["renderId"] == render["id"] and clip["bpm"] == render["bpm"]
    assert (clip["startBeat"], clip["endBeat"]) == (ask["startBeat"], ask["endBeat"])
    assert clip["beats"] == clip["endBeat"] - clip["startBeat"]
    rng = BeatRange(start_beat=ask["startBeat"], end_beat=ask["endBeat"])
    folder = clip_folder(Path(song["folder"]), ask["renderId"], rng)
    assert clip["files"] == [{"stem": s, "file": (folder / f"{s}.wav").as_posix()} for s in ask["stems"]]
