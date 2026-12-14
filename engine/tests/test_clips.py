"""SEND = LOOP (docs/design.md, "Send to Live"): a cut starts on the sample of its first beat, is exactly its beats
long in whole samples and loops without moving a beat; a warp cut keeps the markers inside it, from clip beat 0; a
cut is made once; the plan puts the range's first beat on the start beat; a range is named after its bars. The
renders here are synthesized: one impulse on every beat."""
import json
import os
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from conftest import GOLDEN
from stemista_engine import audio
from stemista_engine.clips import Clipper, Clips, bars_name, clip_folder, position, seconds_at, warp_cut
from stemista_engine.errors import EngineError
from stemista_engine.models import (BeatRange, BridgeLive, GridCheck, Render, SendRequest, Song, StemFile)
from stemista_engine.send import plan

SR = 48000
FIRST = -4.0
CHECK = GridCheck(bar=1, unlocked_ms=[0.0] * 4, locked_ms=[0.0] * 4, max_locked_ms=0.0)


def impulses(at: list[int], frames: int) -> np.ndarray:
    x = np.zeros((frames, 2), np.float32)
    x[at, 0], x[at, 1] = 1.0, 0.5
    return x


def print_render(folder, bpm: float, bars: int = 32, stems=("drums", "bass")) -> tuple[Render, object]:
    """A print render whose file sample 0 is song beat FIRST at `bpm`: an impulse on every beat's sample."""
    rid = f"p{round(bpm * 100)}"
    beats = 4.0 * bars
    per_beat = 60.0 / bpm * SR
    frames = int(round(beats * per_beat))
    rf = folder / "renders" / rid
    for stem in stems:
        audio.write(rf / f"{stem}.wav", impulses([int(round(j * per_beat)) for j in range(int(beats))], frames), SR)
    render = Render(id=rid, bpm=bpm, shift=0, method="print", first_beat=FIRST, beats=beats,
                    files=[StemFile(stem=s, file=str(rf / f"{s}.wav")) for s in stems], warp_markers=None,
                    grid_check=CHECK)
    return render, rf


def warp_render(folder, sample_exact: bool) -> tuple[Render, object]:
    """A warp render of a source drifting around 123.6 BPM after 0.3 s of silence: one marker per beat, an impulse
    on the sample each marker points at."""
    k = np.arange(4 * 20 + 1)
    times = 0.3 + k * 60 / 123.6 + 0.02 * np.sin(k / 7.0)
    if sample_exact:
        times = np.round(times * SR) / SR
    frames = int(np.ceil((times[-1] + 1.0) * SR))
    rf = folder / "renders" / ("wx" if sample_exact else "wf")
    audio.write(rf / "vocals.wav", impulses([int(round(t * SR)) for t in times], frames), SR)
    markers = [(float(b), round(float(t), 6)) for b, t in zip(k, times)]
    render = Render(id=rf.name, bpm=124.0, shift=0, method="warp", first_beat=FIRST, beats=84.0,
                    files=[StemFile(stem="vocals", file=str(rf / "vocals.wav"))], warp_markers=markers,
                    grid_check=CHECK)
    return render, rf


def clicks_of(data: np.ndarray) -> np.ndarray:
    return np.flatnonzero(data[:, 0] > 0.5)


# -- print ----------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("bpm", [120.0, 124.0, 123.37])
def test_a_print_cut_starts_on_its_first_beat_and_is_exactly_its_beats_long(tmp_path, bpm):
    render, rf = print_render(tmp_path, bpm)
    rng = BeatRange(start_beat=32.0, end_beat=96.0)  # 16 bars
    made = Clipper().cut(tmp_path, render, rf, rng, ["bass", "drums"])
    assert list(made.files) == ["bass", "drums"] and made.beats == 64.0 and made.markers is None
    per_beat = 60.0 / bpm * SR
    first = int(round((32.0 - FIRST) * per_beat))
    for stem, file in made.files.items():
        assert file == str(clip_folder(tmp_path, render.id, rng) / f"{stem}.wav")
        assert Path(file).as_posix().endswith(f"clips/{render.id}-32-96/{stem}.wav")
        info = sf.info(file)
        assert (info.samplerate, info.channels, info.subtype) == (SR, 2, "FLOAT")  # the render's format
        data, _ = audio.read(file)
        assert len(data) == int(round(64 * per_beat))
        assert data[0, 0] == 1.0 and data[0, 1] == 0.5  # the first sample is the beat's click
        whole, _ = audio.read(rf / f"{stem}.wav")
        assert np.array_equal(data, whole[first:first + len(data)])  # no fade, bit for bit
        expected = [int(round((32.0 + j - FIRST) * per_beat)) - first for j in range(64)]
        assert clicks_of(data).tolist() == expected
        looped = clicks_of(np.concatenate([data, data, data]))
        assert len(looped) == 192
        assert np.abs(np.diff(looped) - per_beat).max() <= 1.0  # the beat spacing holds across the seams
        if per_beat == int(per_beat):
            assert set(np.diff(looped).tolist()) == {int(per_beat)}


def test_cuts_are_cached_and_cut_again_from_a_newer_render(tmp_path):
    render, rf = print_render(tmp_path, 124.0)
    rng = BeatRange(start_beat=8.0, end_beat=24.0)
    clipper = Clipper()
    made = clipper.cut(tmp_path, render, rf, rng, ["drums", "bass"])
    stamps = {s: os.stat(f).st_mtime_ns for s, f in made.files.items()}
    again = clipper.cut(tmp_path, render, rf, rng, ["drums", "bass"])
    assert again == made and {s: os.stat(f).st_mtime_ns for s, f in again.files.items()} == stamps
    assert Clipper().cut(tmp_path, render, rf, rng, ["bass"]).files["bass"] == made.files["bass"]  # a new engine too
    newer = stamps["drums"] + 10**9
    os.utime(rf / "drums.wav", ns=(newer, newer))
    clipper.cut(tmp_path, render, rf, rng, ["drums", "bass"])
    assert os.stat(made.files["drums"]).st_mtime_ns > stamps["drums"]
    assert os.stat(made.files["bass"]).st_mtime_ns == stamps["bass"]


def test_a_cut_to_the_render_end_and_off_the_beat(tmp_path):
    render, rf = print_render(tmp_path, 124.0, bars=4)
    per_beat = 60.0 / 124.0 * SR
    end = Clipper().cut(tmp_path, render, rf, BeatRange(start_beat=-4.0, end_beat=12.0), ["drums"])
    data, _ = audio.read(end.files["drums"])
    assert len(data) == int(round(16 * per_beat)) and data[0, 0] == 1.0 and \
        "clips/p12400--4-12/" in Path(end.files["drums"]).as_posix()
    half = Clipper().cut(tmp_path, render, rf, BeatRange(start_beat=0.5, end_beat=2.25), ["drums"])
    data, _ = audio.read(half.files["drums"])
    assert len(data) == int(round(1.75 * per_beat)) and "-0.5-2.25/" in Path(half.files["drums"]).as_posix()
    assert clicks_of(data).tolist() == [int(round(b * per_beat)) - int(round(4.5 * per_beat)) for b in (5, 6)]


@pytest.mark.parametrize("start, end, status, words", [
    (-4.5, 8.0, 400, "outside the render"), (0.0, 12.5, 400, "outside the render"),
    (4.0, 4.5, 400, "shorter than one beat"), (4.0, 4.0, 400, "shorter than one beat"),
    (8.0, 4.0, 400, "shorter than one beat"), (float("nan"), 4.0, 400, "not numbers")])
def test_a_range_outside_the_render_or_under_a_beat_is_refused(tmp_path, start, end, status, words):
    render, rf = print_render(tmp_path, 124.0, bars=4)
    with pytest.raises(EngineError) as e:
        Clipper().cut(tmp_path, render, rf, BeatRange(start_beat=start, end_beat=end), ["drums"])
    assert e.value.status == status and words in e.value.message
    assert not (tmp_path / "clips").exists()


def test_a_stem_the_render_lacks_is_a_404(tmp_path):
    render, rf = print_render(tmp_path, 124.0, bars=4, stems=("drums",))
    with pytest.raises(EngineError) as e:
        Clipper().cut(tmp_path, render, rf, BeatRange(start_beat=0.0, end_beat=4.0), ["drums", "vocals"])
    assert e.value.status == 404 and "vocals" in e.value.message


# -- warp -----------------------------------------------------------------------------------------------------------

def test_a_warp_cut_keeps_the_markers_inside_it_from_clip_beat_0(tmp_path):
    render, rf = warp_render(tmp_path, sample_exact=True)
    rng = BeatRange(start_beat=8.0, end_beat=40.0)  # file beats 12..44
    made = Clipper().cut(tmp_path, render, rf, rng, ["vocals"])
    data, _ = audio.read(made.files["vocals"])
    assert data[0, 0] == 1.0  # the file starts on beat 8's sample
    m = made.markers
    source = dict(render.warp_markers)
    assert [b for b, _ in m] == [float(j) for j in range(33)]
    assert m[0] == (0.0, 0.0) and all(s == pytest.approx(source[b + 12.0] - source[12.0], abs=1e-6) for b, s in m)
    assert [int(round(s * SR)) for _, s in m] == clicks_of(data).tolist()[:33]  # every marker on its beat's click
    assert m[-1][1] <= len(data) / SR


@pytest.mark.parametrize("start, end", [(8.0, 40.0), (8.5, 39.25), (-4.0, 0.0), (60.0, 80.0), (70.0, 80.0)])
def test_warp_markers_keep_the_bridge_rules(tmp_path, start, end):
    """At least two, rising in both, within the file, beat 0 at the file's first sample or just after it: the
    bridge's rules (shared/engine-api.ts, BridgeTrack.markers), also past the last tracked beat (76)."""
    render, rf = warp_render(tmp_path, sample_exact=False)
    rng = BeatRange(start_beat=start, end_beat=end)
    made = Clipper().cut(tmp_path, render, rf, rng, ["vocals"])
    frames = audio.info(made.files["vocals"])[0]
    m = made.markers
    assert len(m) >= 2 and m[0][0] == 0.0 and m[-1][0] == end - start
    assert all(b[0] > a[0] and b[1] > a[1] for a, b in zip(m, m[1:]))
    assert 0.0 <= m[0][1] < 1.0 / SR + 1e-6 and m[-1][1] <= frames / SR
    t0 = seconds_at(render.warp_markers, start - FIRST)
    assert m[-1][1] == pytest.approx(seconds_at(render.warp_markers, end - FIRST) - t0, abs=2 / SR)


def test_seconds_at_carries_the_end_segments_on():
    markers = [(0.0, 1.0), (1.0, 1.5), (2.0, 2.5)]
    assert seconds_at(markers, 0.5) == 1.25 and seconds_at(markers, 1.5) == 2.0
    assert seconds_at(markers, -1.0) == 0.5 and seconds_at(markers, 3.0) == 3.5


def test_a_warp_cut_of_a_render_without_markers_is_refused(tmp_path):
    render, _ = warp_render(tmp_path, sample_exact=True)
    with pytest.raises(EngineError):
        warp_cut(render.model_copy(update={"warp_markers": None}), BeatRange(start_beat=0.0, end_beat=4.0), SR)


# -- names ----------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("start, end, name", [
    (128.0, 192.0, "Bars 33-48"), (0.0, 64.0, "Bars 1-16"), (128.0, 132.0, "Bar 33"), (-4.0, 0.0, "Bar 0"),
    (129.0, 192.0, "33.2-49.1"), (128.0, 191.0, "33.1-48.4"), (129.5, 132.0, "33.2.3-34.1"),
    (127.99999999, 192.00000001, "Bars 33-48")])
def test_a_range_is_named_after_its_bars(start, end, name):
    assert bars_name(BeatRange(start_beat=start, end_beat=end)) == name


def test_positions_are_lives():
    assert [position(b) for b in (0.0, 1.0, 3.0, 4.0, 4.25, -1.0, -4.0)] == \
        ["1.1", "1.2", "1.4", "2.1", "2.1.2", "0.4", "0.1"]


# -- the plan -------------------------------------------------------------------------------------------------------

def golden(name: str) -> dict:
    return json.loads((GOLDEN / "engine" / f"{name}.json").read_text(encoding="utf-8"))


@pytest.fixture
def ranged():
    song, render = Song.model_validate(golden("Song")), Render.model_validate(golden("Render"))
    live = BridgeLive.model_validate(golden("BridgeLive"))
    clips = Clips(files={f.stem: f"/cut/{f.stem}.wav" for f in render.files} | {"mix": "/cut/mix.wav"}, beats=64.0,
                  markers=None)
    req = dict(bpm=124.0, shift=3, method="print", formant=True, pitch_drums=False,
               stems=["vocals", "drums", "bass", "other"], range=BeatRange(start_beat=128.0, end_beat=192.0),
               target="arrangement", start="afterLast", tempo="live", at_selected=True, full_mix=True, locators=True)
    return song, render, live, clips, req


def test_a_ranged_plan_puts_the_range_on_the_start_beat_without_a_pickup(ranged):
    song, render, live, clips, req = ranged
    assert live.last_clip_end == 61.25 and render.first_beat == -4.0
    p, start = plan(song, render, SendRequest(**req), live, "/render/mix.wav", clips)
    assert start == 64.0  # 61.25 up to its bar; the whole song's clips would start a pre-bar earlier, at 60
    assert [(t.file, t.start_beat, t.length_beats, t.warp, t.markers, t.muted) for t in p.tracks] == \
        [(f"/cut/{s}.wav", 64.0, 64.0, "pin", None, False) for s in ("vocals", "drums", "bass", "other")] + \
        [("/cut/mix.wav", 64.0, 64.0, "pin", None, True)]
    assert [(loc.beat, loc.name) for loc in p.locators] == [(64.0, "Bars 33-48")]
    p, start = plan(song, render, SendRequest(**{**req, "start": "bar1"}), live, "/render/mix.wav", clips)
    assert start == 0.0 and p.tracks[0].start_beat == 0.0  # no pickup bar to make room for
    p, start = plan(song, render, SendRequest(**{**req, "start": "playhead"}), live, None, clips)
    assert start == 36.0 and len(p.tracks) == 4  # the playhead at 37.5, down to its bar; FULL MIX off without a mix
    off = BeatRange(start_beat=129.0, end_beat=192.0)
    p, _ = plan(song, render, SendRequest(**{**req, "range": off}), live, None, clips)
    assert [(loc.beat, loc.name) for loc in p.locators] == [(64.0, "33.2-49.1")]


def test_a_ranged_plan_in_the_session_and_with_markers(ranged):
    song, render, live, clips, req = ranged
    p, start = plan(song, render, SendRequest(**{**req, "target": "session"}), live, "/render/mix.wav", clips)
    assert start == 0.0 and p.locators == [] and p.scene_name == f"{song.title} · Bars 33-48"
    assert all(t.length_beats == 64.0 and t.warp == "pin" for t in p.tracks)
    warp = render.model_copy(update={"method": "warp", "warp_markers": [(0.0, 0.0), (1.0, 0.5)]})
    marked = Clips(files=clips.files, beats=64.0, markers=[(0.0, 0.0), (32.0, 15.5), (64.0, 31.0)])
    p, start = plan(song, warp, SendRequest(**{**req, "method": "warp"}), live, "/render/mix.wav", marked)
    assert start == 64.0
    assert all(t.warp == "markers" and t.markers == [(0.0, 0.0), (32.0, 15.5), (64.0, 31.0)] and
               t.start_beat == 64.0 and t.length_beats == 64.0 for t in p.tracks)


def test_a_plan_without_a_range_is_unchanged(ranged):
    song, render, live, _, req = ranged
    sent = golden("BridgePlan")
    p, start = plan(song, render, SendRequest(**{**req, "range": None}), live, sent["tracks"][-1]["file"])
    assert start == golden("SendResult")["startBeat"] and p.dump() == sent
    old = {k: v for k, v in req.items() if k != "range"}  # an older UI leaves range out
    assert SendRequest(**old).range is None and plan(song, render, SendRequest(**old), live, None)[1] == start
