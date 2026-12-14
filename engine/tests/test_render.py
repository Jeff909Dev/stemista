"""The tempo lock (docs/design.md, "Falsifiable target"): a click track drifting +-0.5 BPM around 123.6 renders at
124.00 with every click within 1 ms of its grid line, on every stem; stems from one map keep identical timing;
sample 0 is a bar line; the transpose and the formant compensation do what they say."""
import json
import math

import numpy as np
import pytest

from stemista_engine import audio, grid as gridlib
from stemista_engine.models import RenderRequest
from stemista_engine.render import Renderer, time_map
from stemista_engine.synth import SR, _add, click, drifting_beats, formant_voice

PICKUP = 2
BARS = 24
CLICK_S = 0.004


def click_track(beats: np.ndarray, duration: float, freq: float) -> np.ndarray:
    x = np.zeros(int(math.ceil(duration * SR)))
    for t in beats:
        _add(x, float(t), lambda u: 0.8 * click(u, freq, CLICK_S), CLICK_S)
    return np.stack([x, x], axis=1).astype(np.float32)


def measure(signal: np.ndarray, at: float, freq: float, window: float = 0.03) -> float:
    """Where the click near `at` starts, from the cross-correlation peak with its template (seconds)."""
    m = signal.mean(axis=1)
    template = click(np.arange(int(CLICK_S * SR)) / SR, freq, CLICK_S)
    a = max(0, int((at - window) * SR))
    b = min(len(m), int((at + window) * SR) + len(template))
    xc = np.correlate(m[a:b], template, mode="valid")
    j = int(np.argmax(xc))
    d = 0.0
    if 0 < j < len(xc) - 1:
        y0, y1, y2 = xc[j - 1], xc[j], xc[j + 1]
        den = y0 - 2 * y1 + y2
        d = 0.5 * (y0 - y2) / den if den != 0 else 0.0
    return (a + j + d) / SR


@pytest.fixture(scope="module")
def clicks(tmp_path_factory, render_tool):
    folder = tmp_path_factory.mktemp("song")
    beats = drifting_beats(PICKUP + BARS * 4 + 1, 123.6, 0.5, start=0.31, period_beats=37.0)
    duration = float(beats[-1] + 1.5)
    a = click_track(beats, duration, 3000.0)
    b = click_track(beats, duration, 1200.0)
    t = np.arange(len(a)) / SR
    sine = np.stack([0.3 * np.sin(2 * np.pi * 440.0 * t)] * 2, axis=1).astype(np.float32)
    f0 = np.full(len(t), 150.0)
    vowel = formant_voice(t, f0, formants=((700, 70), (1220, 90), (2600, 120)))
    vowel = np.stack([0.3 * vowel] * 2, axis=1).astype(np.float32)
    stems = {"drums": folder / "stems" / "drums.wav", "other": folder / "stems" / "other.wav",
             "bass": folder / "stems" / "bass.wav", "vocals": folder / "stems" / "vocals.wav"}
    audio.write(stems["drums"], a, SR)
    audio.write(stems["other"], b, SR)
    audio.write(stems["bass"], sine, SR)
    audio.write(stems["vocals"], vowel, SR)
    source = folder / "source.wav"
    audio.write(source, a + b, SR)
    g = gridlib.build(beats, beats[PICKUP::4], duration)
    return {"folder": folder, "beats": beats, "grid": g, "stems": stems, "source": source}


def request(bpm=124.0, shift=0, method="print", formant=False, stems=("drums", "other")):
    return RenderRequest(bpm=bpm, shift=shift, method=method, formant=formant, pitch_drums=False, stems=list(stems))


def errors_ms(path, grid, bpm, freq):
    data, _ = audio.read(path)
    pre = grid.pre_bars * 4
    out = []
    for i in range(len(grid.beats)):
        k = i - grid.first
        line = (k + pre) * 60.0 / bpm
        out.append((measure(data, line, freq) - line) * 1000.0)
    return np.array(out)


def test_grid_of_the_click_track(clicks):
    g = clicks["grid"]
    assert g.first == PICKUP and g.pre_bars == 1 and g.bars == BARS + 1
    assert abs(g.bpm - 123.6) < 0.05
    assert 0.3 < g.drift < 0.6
    assert g.confidence == 1.0


def test_every_click_within_1ms_at_124(clicks):
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"], request())
    files = {f.stem: f.file for f in r.files}
    a = errors_ms(files["drums"], clicks["grid"], 124.0, 3000.0)
    b = errors_ms(files["other"], clicks["grid"], 124.0, 1200.0)
    print(f"\nclicks at 124.00: max |error| {np.abs(a).max():.3f} ms (drums), {np.abs(b).max():.3f} ms (other); "
          f"mean {a.mean():.3f} ms; stems differ by at most {np.abs(a - b).max():.3f} ms")
    assert np.abs(a).max() < 1.0
    assert np.abs(b).max() < 1.0
    # One map, identical timing: a 3 kHz and a 1.2 kHz click land within 5 samples of each other (the stretcher's
    # phase differs a little with frequency; the map is the same sample for sample).
    assert np.abs(a - b).max() < 0.1
    assert r.grid_check.max_locked_ms < 1.0


def test_sample_zero_is_a_bar_line_and_the_pickup_sits_in_the_pre_bars(clicks):
    g = clicks["grid"]
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], g, request())
    data, sr = audio.read(r.files[0].file)
    assert r.first_beat == -4.0 and r.beats == 4.0 * (g.pre_bars + g.bars)
    assert len(data) == round(r.beats * 60 / 124.0 * SR)
    period = 60 / 124.0
    # The pickup's two clicks are song beats -2 and -1: 2 and 3 beats after sample 0; bar 1 is 4 beats in.
    for k in (-2, -1, 0):
        line = (k + 4) * period
        assert abs(measure(data, line, 3000.0) - line) < 0.001
    # Before the pickup: silence (the pre-bar is padded), so sample 0 is the bar line of beat -4.
    assert np.abs(data[: int(1.5 * period * SR)]).max() < 1e-3


def test_song_tempo_straightens_at_the_average(clicks):
    g = clicks["grid"]
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], g, request(bpm=g.bpm))
    a = errors_ms(r.files[0].file, g, g.bpm, 3000.0)
    print(f"\nclicks at the song's {g.bpm:.2f}: max |error| {np.abs(a).max():.3f} ms")
    assert np.abs(a).max() < 1.0


def dominant_hz(x: np.ndarray, lo: float = 100, hi: float = 2000) -> float:
    m = x.mean(axis=1)[len(x) // 4: 3 * len(x) // 4]
    n = 1 << int(np.log2(len(m)))
    spec = np.abs(np.fft.rfft(m[:n] * np.hanning(n)))
    freqs = np.fft.rfftfreq(n, 1 / SR)
    band = (freqs >= lo) & (freqs <= hi)
    i = int(np.flatnonzero(band)[np.argmax(spec[band])])
    y0, y1, y2 = np.log(spec[i - 1:i + 2] + 1e-12)
    d = 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2)
    return (i + d) * SR / n


def test_plus_three_semitones_moves_a_sine_by_2_pow_3_12(clicks):
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"],
                          request(shift=3, stems=("bass", "drums")))
    files = {f.stem: f.file for f in r.files}
    hz = dominant_hz(audio.read(files["bass"])[0])
    expected = 440.0 * 2 ** (3 / 12)
    print(f"\n+3 semitones: 440 Hz -> {hz:.2f} Hz (expected {expected:.2f}, {100 * (hz / expected - 1):+.3f} %)")
    assert abs(hz / expected - 1) < 0.005
    # DRUMS never transpose without PITCH DRUMS: the clicks keep their 3 kHz
    assert abs(dominant_hz(audio.read(files["drums"])[0], 1000, 6000) / 3000.0 - 1) < 0.01


def envelope_centroid(x: np.ndarray, top: float = 4000.0) -> float:
    """The centroid below `top` of the spectral envelope (the harmonic peaks, interpolated)."""
    m = x.mean(axis=1)[len(x) // 4: 3 * len(x) // 4]
    n = 1 << 16
    spec = np.abs(np.fft.rfft(m[:n] * np.hanning(n)))
    freqs = np.fft.rfftfreq(n, 1 / SR)
    from scipy.ndimage import maximum_filter1d
    env = maximum_filter1d(spec, size=int(200 / (SR / n)))  # rides the harmonic peaks
    band = (freqs > 80) & (freqs < top)
    return float((freqs[band] * env[band]).sum() / env[band].sum())


def test_formant_keeps_the_spectral_envelope_in_place(clicks):
    base = envelope_centroid(audio.read(clicks["stems"]["vocals"])[0])
    on = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"],
                           request(shift=3, formant=True, stems=("vocals",)))
    off = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"],
                            request(shift=3, formant=False, stems=("vocals",)))
    c_on = envelope_centroid(audio.read(on.files[0].file)[0])
    c_off = envelope_centroid(audio.read(off.files[0].file)[0])
    print(f"\nformant envelope centroid: source {base:.0f} Hz, +3 with formant {c_on:.0f} Hz "
          f"({c_on / base:.3f}x), without {c_off:.0f} Hz ({c_off / base:.3f}x)")
    assert abs(c_on / base - 1) < 0.06
    assert c_off / base > 1.10


def test_warp_keeps_the_stems_and_pins_every_beat(clicks):
    g = clicks["grid"]
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], g, request(method="warp"))
    data, _ = audio.read(r.files[0].file)
    src, _ = audio.read(clicks["stems"]["drums"])
    head = round(-g.time(-4) * SR)
    assert np.array_equal(data[head:head + len(src)], src)  # no stretch, no shift
    assert not data[:head].any() and not data[head + len(src):].any()  # silence before and after
    assert r.first_beat == -4.0 and len(r.warp_markers) == len(g.beats) + 2
    assert r.warp_markers[0] == (0.0, pytest.approx(0.0, abs=1e-4))
    for beat, sec in r.warp_markers[2:]:
        assert abs(measure(data, sec, 3000.0) - sec) < 0.0002, beat
    # whole bars: the file ends where its markers' last segment, extrapolated, reaches a bar line
    assert r.beats % 4 == 0 and r.beats >= g.beat_at(len(src) / SR) + 4
    (b0, s0), (b1, s1) = r.warp_markers[-2], r.warp_markers[-1]
    end_beat = b1 + (len(data) / SR - s1) * (b1 - b0) / (s1 - s0)
    assert end_beat == pytest.approx(r.beats, abs=1e-3)


def test_warp_with_a_shift_is_whole_bars_too(clicks):
    r = Renderer().render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"],
                          request(method="warp", shift=2, stems=("bass",)))
    data, _ = audio.read(r.files[0].file)
    src, _ = audio.read(clicks["stems"]["bass"])
    head = round(-clicks["grid"].time(-4) * SR)
    assert r.beats % 4 == 0 and len(data) > head + len(src)
    assert abs(dominant_hz(data[head:head + len(src)]) / (440 * 2 ** (2 / 12)) - 1) < 0.005


def test_renders_are_cached_and_shared_stems_are_linked(clicks):
    renderer = Renderer()
    a = renderer.render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"], request(bpm=125.0))
    drums = next(f.file for f in a.files if f.stem == "drums")
    mtime = audio.Path(drums).stat().st_mtime_ns
    again = renderer.render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"], request(bpm=125.0))
    assert again.id == a.id and audio.Path(drums).stat().st_mtime_ns == mtime
    shifted = renderer.render(clicks["folder"], clicks["source"], clicks["stems"], clicks["grid"],
                              request(bpm=125.0, shift=2))
    assert shifted.id != a.id
    shifted_drums = next(f.file for f in shifted.files if f.stem == "drums")
    assert audio.Path(shifted_drums).stat().st_ino == audio.Path(drums).stat().st_ino  # drums do not transpose


def test_time_map_anchors_every_beat(clicks):
    g = clicks["grid"]
    anchors, beats = time_map(g, 124.0)
    assert len(anchors) == len(g.beats) + 2  # two extrapolated pre-bar beats before the pickup
    assert anchors[0][1] == 0.0 and anchors[4][0] == pytest.approx(g.first_downbeat)
    assert all(b[0] > a[0] and b[1] > a[1] for a, b in zip(anchors, anchors[1:]))
    assert json.dumps(anchors)  # plain floats


def test_a_drumless_intro_follows_the_music_and_the_body_stays_locked(tmp_path, render_tool):
    """A steady 126 BPM body with a click on every beat, after an 8-bar intro without drums whose tracked beats
    carry +-6 % jitter (Beat This! in a free intro): the intro's stretch ratio changes by at most 2 % from one beat
    to the next, and every click of the body lands within 1 ms of its grid line."""
    from stemista_engine import onsets
    rng = np.random.default_rng(12)
    period = 60 / 126.0
    truth = 0.5 + np.arange(32 + 96 + 1) * period  # 8 intro bars, then 24 bars of body
    intro = 32
    tracked = truth.copy()
    tracked[:intro] += rng.uniform(-0.03, 0.03, intro) * period  # intervals off by up to +-6 %
    duration = float(truth[-1] + 1.0)
    drums = click_track(truth[intro:], duration, 3000.0)
    t = np.arange(len(drums)) / SR
    pad = np.stack([0.2 * np.sin(2 * np.pi * 220 * t)] * 2, axis=1).astype(np.float32)
    stems = {"drums": tmp_path / "drums.wav", "other": tmp_path / "other.wav"}
    audio.write(stems["drums"], drums, SR)
    audio.write(stems["other"], pad, SR)
    times, strengths = onsets.detect(drums, SR)
    raw_steps = gridlib.ratio_steps(tracked[:intro + 1])
    g = gridlib.build(tracked, tracked[::4], duration, onsets=times, strengths=strengths, tracked=True)
    assert g.anchored[intro + 1:].all() and not g.anchored[:intro - 6].any()
    steps = gridlib.ratio_steps(g.beats[:intro + 2])
    print(f"\nintro ratio steps: tracker max {100 * raw_steps.max():.1f} %, map max {100 * steps.max():.2f} %")
    assert raw_steps.max() > 0.06 and steps.max() <= 0.02
    assert g.free_bars() == [(1, 8)]
    r = Renderer().render(tmp_path, stems["drums"], stems, g, request(stems=("drums", "other")))
    data, _ = audio.read(next(f.file for f in r.files if f.stem == "drums"))
    pre = g.pre_bars * 4
    errors = [(measure(data, (k + pre) * 60 / 124.0, 3000.0) - (k + pre) * 60 / 124.0) * 1000
              for k in range(intro - g.first, len(truth) - g.first - 1)]
    print(f"body clicks at 124: max |error| {np.max(np.abs(errors)):.3f} ms")
    assert np.max(np.abs(errors)) < 1.0


def test_the_render_tool_reads_and_writes_any_file_name(tmp_path, render_tool, monkeypatch):
    """A song folder named after a title in any script, under a user name with a space and accents (on Windows the
    tool takes its arguments as UTF-16, not in the PC's code page), and an output that already exists is replaced."""
    from stemista_engine import render as renderlib
    monkeypatch.setenv("STEMISTA_RENDER_TOOL", str(render_tool))
    folder = tmp_path / "José Ñandú" / "東京 Ünïcödé — ñ (Extended Mix)"
    folder.mkdir(parents=True)
    t = np.arange(SR) / SR
    audio.write(folder / "vocals.wav", np.stack([np.sin(2 * np.pi * 440 * t)] * 2, axis=1), SR)
    map_file = folder / "map.json"
    map_file.write_text(json.dumps({"anchors": [[0.0, 0.0], [1.0, 2.0]], "outputSamples": 2 * SR}), encoding="utf-8")
    dest = folder / "renders" / "a1" / "vocals.wav"
    dest.parent.mkdir(parents=True)
    dest.write_bytes(b"an older render")
    renderlib.run_tool(map_file, folder / "vocals.wav", dest, 0, False)
    data, sr = audio.read(dest)
    assert sr == SR and data.shape == (2 * SR, 2)
    assert not list(dest.parent.glob("*.part"))
