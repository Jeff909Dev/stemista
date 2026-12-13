"""The grid from synthetic tracker output: average tempo, drift, preBars, bars, confidence, and the fixes."""
import numpy as np
import pytest

from stemista_engine import grid as gridlib
from stemista_engine.grid import Fixes, build, clean, snap
from stemista_engine.synth import drifting_beats


def tracked(bpm=123.6, drift=0.4, bars=32, pickup=2, start=0.25):
    beats = drifting_beats(pickup + bars * 4 + 1, bpm, drift, start)
    return beats, beats[pickup::4], float(beats[-1] + 1.0)


def test_average_tempo_drift_pre_bars_and_bars():
    beats, downbeats, duration = tracked()
    g = build(beats, downbeats, duration)
    assert g.first == 2 and g.first_downbeat == pytest.approx(beats[2])
    assert g.bpm == pytest.approx(123.6, abs=0.03)
    assert 0.3 <= g.drift <= 0.45
    assert g.pre_bars == 1  # the two-beat pickup needs one bar before bar 1
    assert g.bars == 33  # 32 bars, then the last downbeat's bar running into the 1 s tail
    assert g.confidence == 1.0
    curve = g.tempo_curve()
    assert curve[0][0] == 1 and len(curve) == g.bars
    assert max(abs(b - g.bpm) for _, b in curve[:32]) == pytest.approx(g.drift, abs=0.01)


def test_constant_tempo_has_no_drift_and_a_zero_unlocked_error():
    beats, downbeats, duration = tracked(bpm=124.0, drift=0.0)
    g = build(beats, downbeats, duration)
    assert g.bpm == 124.0 and g.drift == 0.0
    assert max(abs(v) for v in g.unlocked_ms(20)) < 1e-6


def test_drift_shows_in_the_unlocked_error():
    beats, downbeats, duration = tracked(drift=0.5)
    g = build(beats, downbeats, duration)
    worst = max(max(abs(v) for v in g.unlocked_ms(b)) for b in g.tracked_bars())
    assert worst > 20.0  # +-0.5 BPM drifts tens of ms away from a constant grid


def test_a_song_that_starts_on_its_downbeat_has_no_pre_bars():
    beats, downbeats, duration = tracked(pickup=0, start=0.0)
    assert build(beats, downbeats, duration).pre_bars == 0
    beats, downbeats, duration = tracked(pickup=0, start=0.5)
    assert build(beats, downbeats, duration).pre_bars == 1


def test_time_and_beat_at_are_inverse_and_extrapolate():
    beats, downbeats, duration = tracked()
    g = build(beats, downbeats, duration)
    for k in (-6.0, -2.0, 0.0, 3.5, 17.25, 140.0):
        assert g.beat_at(g.time(k)) == pytest.approx(k, abs=1e-9)
    assert g.time(-3) == pytest.approx(beats[0] - (beats[1] - beats[0]))
    assert g.time(g.last_beat + 2) == pytest.approx(beats[-1] + 2 * (beats[-1] - beats[-2]))


def test_halve_double_and_back():
    beats, downbeats, duration = tracked(bpm=124.0, drift=0.0)
    g = build(beats, downbeats, duration)
    halved = build(beats, downbeats, duration, Fixes().apply("halve"))
    assert halved.bpm == 62.0
    assert halved.first_downbeat == pytest.approx(g.first_downbeat)  # the half that holds the downbeats
    doubled = build(beats, downbeats, duration, Fixes().apply("double"))
    assert doubled.bpm == 248.0
    back = Fixes().apply("halve").apply("double")
    assert back == Fixes() and np.array_equal(build(beats, downbeats, duration, back).beats, g.beats)


def test_double_tempo_tracker_halved_finds_its_bars():
    # A tracker that heard 247 BPM: beats twice as dense, a downbeat every 4 of them (every 2 real beats).
    real = drifting_beats(2 + 32 * 4 + 1, 123.6, 0.0, 0.25)
    dense = np.sort(np.concatenate([real, (real[:-1] + real[1:]) / 2]))
    downbeats = dense[4::4]
    g = build(dense, downbeats, float(real[-1] + 1), Fixes(tempo=-1))
    assert g.bpm == pytest.approx(123.6, abs=0.01)
    assert g.confidence == pytest.approx(0.5, abs=0.02)  # half the tracker's downbeats are not bar lines


def test_downbeat_earlier_and_later_move_the_bar_lines_one_beat():
    beats, downbeats, duration = tracked()
    g = build(beats, downbeats, duration)
    earlier = build(beats, downbeats, duration, Fixes().apply("downbeatEarlier"))
    later = build(beats, downbeats, duration, Fixes().apply("downbeatLater"))
    assert earlier.first == 1 and earlier.first_downbeat == pytest.approx(beats[1])
    assert later.first == 3 and later.first_downbeat == pytest.approx(beats[3])
    assert Fixes().apply("downbeatEarlier").apply("downbeatLater") == Fixes()
    # four moves one way come back to the start
    f = Fixes()
    for _ in range(4):
        f = f.apply("downbeatLater")
    assert build(beats, downbeats, duration, f).first == g.first


def test_clean_fills_a_missed_beat_and_drops_a_doubled_one():
    beats, _, _ = tracked(bpm=120.0, drift=0.0, bars=8)
    missing = np.delete(beats, 10)
    filled = clean(missing)
    assert len(filled) == len(beats) and np.allclose(filled, beats)
    doubled = np.sort(np.append(beats, beats[5] + 0.03))
    assert np.allclose(clean(doubled), beats)


def test_snap_moves_beats_onto_drum_hits_and_carries_the_gaps():
    beats, downbeats, duration = tracked(bpm=124.0, drift=0.0, bars=8)
    rng = np.random.default_rng(1)
    hits = beats + rng.uniform(-0.009, 0.009, len(beats))  # the tracker is +-9 ms off the real hits
    hits_without = np.delete(hits, [12, 13])  # a break with no drum hit on two beats
    snapped = snap(beats, hits_without, np.ones(len(hits_without)))
    keep = [i for i in range(len(beats)) if i not in (12, 13)]
    assert np.allclose(snapped[keep], hits[keep])
    assert abs(snapped[12] - beats[12]) < 0.01  # moved with its neighbours, not left where the tracker put it
    assert np.all(np.diff(snapped) > 0)


def test_fixes_are_clamped():
    f = Fixes()
    for _ in range(5):
        f = f.apply("double")
    assert f.tempo == gridlib.MAX_TEMPO_FIX


def test_stray_tracker_beats_move_onto_the_local_line_then_onto_the_drums():
    truth = drifting_beats(2 + 32 * 4 + 1, 123.6, 0.4, 0.25)
    duration = float(truth[-1] + 1.0)
    rng = np.random.default_rng(2)
    tracked = truth + rng.normal(0, 0.003, len(truth))  # a tracker's jitter
    strays = rng.choice(np.arange(4, len(truth) - 4), 12, replace=False)
    tracked[strays] += rng.choice([-1, 1], 12) * rng.uniform(0.03, 0.045, 12)  # and its stray beats
    raw = build(tracked, truth[2::4], duration)
    assert np.abs(raw.beats - truth).max() > 0.029 and raw.drift >= 2.0  # left alone, they bend the map
    lined = build(tracked, truth[2::4], duration, tracked=True)
    assert np.abs(lined.beats - truth).max() < 0.012 and lined.drift < 1.5
    snapped = build(tracked, truth[2::4], duration, onsets=truth, strengths=np.ones(len(truth)), tracked=True)
    assert np.abs(snapped.beats - truth).max() < 1e-9
    assert snapped.drift == pytest.approx(build(truth, truth[2::4], duration).drift, abs=0.01)


def test_regularize_keeps_a_real_drift_and_a_tempo_change():
    a = drifting_beats(64, 120.0, 0.0, 0.0)
    b = drifting_beats(65, 126.0, 0.0, float(a[-1]))[1:]  # 120 to 126 BPM at once
    beats = np.concatenate([a, b])
    out = gridlib.regularize(beats)
    assert np.abs(out - beats).max() < 0.012  # nothing a local line calls a stray, even around the change
    drifting = drifting_beats(130, 123.6, 0.5, 0.25)
    assert np.allclose(gridlib.regularize(drifting), drifting)
