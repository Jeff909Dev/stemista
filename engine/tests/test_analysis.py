"""analysis.json: the tracker's raw output kept as it came, the fixes on top, the snap to the drum hits."""
import numpy as np
import pytest

from stemista_engine.analysis import AnalysisState
from stemista_engine.key import analyze as analyze_key
from stemista_engine.onsets import detect
from stemista_engine.synth import SR, fake_song


@pytest.fixture(scope="module")
def tracked():
    s = fake_song(bars=16, seed=11)
    rng = np.random.default_rng(4)
    beats = s.beats + rng.normal(0, 0.006, len(s.beats))  # a tracker 6 ms off on average
    beats[[20, 41, 42]] += 0.04  # and three stray beats
    times, strengths = detect(s.parts["drums"], SR)
    key = analyze_key(s.stems(4), SR)
    state = AnalysisState(beats=beats.tolist(), downbeats=s.downbeats.tolist(), exact=False,
                          duration=len(s.mix) / SR, key=key, onsets=times.tolist(), strengths=strengths.tolist())
    return s, state


def test_tracked_beats_land_on_the_kicks(tracked):
    s, state = tracked
    a = state.analysis()
    err = np.abs(np.array(a.beats) - s.beats) * 1000
    kicks = slice(s.first, s.first + 16 * 4)  # the pickup and the last beat have no kick
    assert err[kicks].max() < 1.0  # every beat with a kick on it (the detector reads a kick within 1 ms of its start)
    assert err.max() < 15.0  # the others keep the tracker's estimate, strays put back on the local line
    assert a.drift_bpm < 1.0 and a.bpm == pytest.approx(123.6, abs=0.05)  # the last bar ends on a kick-less beat


def test_saved_and_loaded_with_its_fixes(tracked, tmp_path):
    _, state = tracked
    path = tmp_path / "analysis.json"
    first = state.save(path)
    loaded = AnalysisState.load(path)
    assert loaded.beats == state.beats and loaded.analysis() == first
    halved = loaded.fix_grid("halve")
    halved.save(path)
    again = AnalysisState.load(path)
    assert again.fixes.tempo == -1 and again.beats == loaded.beats  # the raw beats never change
    assert again.fix_grid("double").analysis() == first


def test_a_drumless_intro_is_reported_as_free_bars():
    s = fake_song(bars=16, seed=11)
    rng = np.random.default_rng(5)
    beats = s.beats + rng.normal(0, 0.012, len(s.beats))  # a tracker unsure of itself
    times, strengths = detect(s.parts["drums"], SR)
    late = times > s.beats[s.first + 4 * 6]  # the drums come in at bar 7
    state = AnalysisState(beats=beats.tolist(), downbeats=s.downbeats.tolist(), exact=False,
                          duration=len(s.mix) / SR, key=analyze_key(s.stems(4), SR),
                          onsets=times[late].tolist(), strengths=strengths[late].tolist())
    a = state.analysis()
    assert a.free_bars and a.free_bars[0][0] == 1 and 5 <= a.free_bars[0][1] <= 7
    assert a.dump()["freeBars"] == [list(r) for r in a.free_bars]
    assert a.drift_bpm < 1.0  # the drums' bars only
