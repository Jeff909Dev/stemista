"""shared/golden/key-shift.json and camelot.json: the rules the engine and the UI share."""
import json

import pytest

from conftest import GOLDEN
from stemista_engine.key import camelot, label, shift
from stemista_engine.models import Key

SHIFTS = json.loads((GOLDEN / "key-shift.json").read_text(encoding="utf-8"))["cases"]
CAMELOT = json.loads((GOLDEN / "camelot.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", SHIFTS, ids=[c["name"] for c in SHIFTS])
def test_key_shift(case):
    source, target = Key(**case["input"]["source"]), Key(**case["input"]["target"])
    assert shift(source, target) == case["output"]


@pytest.mark.parametrize("case", CAMELOT, ids=[f'{c["input"]["root"]}{c["input"]["mode"]}' for c in CAMELOT])
def test_camelot_and_label(case):
    key = Key(**case["input"])
    assert camelot(key) == case["output"]["camelot"]
    assert label(key) == case["output"]["label"]


def test_every_shift_is_the_shortest_move():
    for s in range(24):
        for t in range(24):
            move = shift(Key(root=s % 12, mode="minor" if s < 12 else "major"),
                         Key(root=t % 12, mode="minor" if t < 12 else "major"))
            assert -6 <= move <= 5
