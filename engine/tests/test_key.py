"""Key detection on synthetic chords in known keys, the confidence rules and the override, and the numpy chain
(Windows, where Essentia has no wheel) against Essentia stage by stage."""
import json
import sys
from pathlib import Path

import numpy as np
import pytest

from stemista_engine import key as keylib
from stemista_engine.models import Key, KeyVote
from stemista_engine.synth import SR, chords_signal

ALL = [Key(root=r, mode=m) for m in ("minor", "major") for r in range(12)]
CHAINS = ["essentia", "numpy"]
needs_essentia = pytest.mark.skipif(not keylib.essentia_available(), reason="Essentia is not installed")
ANSWERS = Path(__file__).resolve().parent / "data" / "key-essentia.json"


@pytest.fixture(params=CHAINS)
def chain(request, monkeypatch):
    """Runs a test with Essentia (where it imports) and with the numpy chain that stands in for it on Windows."""
    if request.param == "essentia" and not keylib.essentia_available():
        pytest.skip("Essentia is not installed")
    if request.param == "numpy":
        monkeypatch.setattr(keylib, "_essentia", lambda: None)
    return request.param


def relative_minor(k: Key) -> Key:
    return k if k.mode == "minor" else Key(root=(k.root + 9) % 12, mode="minor")


@pytest.mark.parametrize("k", ALL, ids=[keylib.label(k) for k in ALL])
def test_all_24_keys(k, chain):
    x = chords_signal(k.root, k.mode, seconds=10.0)
    result = keylib.analyze({"other": x, "bass": x * 0.5}, SR)
    assert result.detected.mode == "minor"  # edmm reports major modes as minor (Essentia's docs)
    if k.mode == "minor":
        assert result.detected == k
    else:
        # A major key comes back as its relative minor (same notes, same Camelot number), or the major key is
        # the runner-up.
        assert result.detected == relative_minor(k) or result.alternative.key == k
    assert result.confidence == keylib.level(result.strength)  # both stems agree
    assert len(result.chroma) == 12 and max(result.chroma) == 1.0
    assert result.alternative is not None and result.alternative.key != result.detected


@needs_essentia
def test_the_chain_answers_like_key_extractor():
    import essentia.standard as es
    for k in (Key(root=0, mode="minor"), Key(root=7, mode="major"), Key(root=6, mode="minor")):
        x = chords_signal(k.root, k.mode, seconds=10.0)
        mine, strength, _, _ = keylib.detect_one(x, SR)
        x44 = keylib._resample(x, SR)
        name, scale, ref_strength = es.KeyExtractor(profileType="edmm", sampleRate=keylib.KEY_SR)(x44)
        assert mine == Key(root=keylib.ESSENTIA_ROOTS[name], mode=scale)
        assert strength == pytest.approx(ref_strength, abs=0.02)


def test_chroma_starts_at_c():
    x = chords_signal(0, "minor", seconds=8.0)  # C minor: C, Eb and G strongest
    chroma = keylib.analyze({"other": x}, SR).chroma
    top = sorted(range(12), key=lambda i: -chroma[i])[:3]
    assert set(top) <= {0, 3, 7, 8, 10, 5} and 0 in top


def test_confidence_levels():
    assert keylib.level(0.95) == "high" and keylib.level(0.85) == "high"
    assert keylib.level(0.8) == "medium" and keylib.level(0.75) == "medium"
    assert keylib.level(0.5) == "low"
    assert keylib.lower("high") == "medium" and keylib.lower("medium") == "low" and keylib.lower("low") == "low"


def test_the_confidence_rule():
    c = keylib.confidence
    assert c(0.9, 1.0, True) == "high" and c(0.9, 1.0, None) == "high"
    assert c(0.9, 0.7, True) == "medium"  # "high" needs the key to hold over 80 % of the song
    assert c(0.9, 0.4, True) == "low"  # under 50 %: one more level down
    assert c(0.8, 1.0, True) == "medium" and c(0.8, 0.4, True) == "low"
    assert c(0.9, 1.0, False) == "medium" and c(0.8, 1.0, False) == "low"  # the full mix reads another key
    assert c(0.6, 1.0, True) == "low"


def test_a_song_whose_key_moves_is_not_trusted():
    a = chords_signal(9, "minor", seconds=40.0)
    steady = keylib.analyze({"other": np.concatenate([a, a, a])}, SR)
    moving = keylib.analyze({"other": np.concatenate([a, chords_signal(2, "minor", seconds=40.0),
                                                      chords_signal(6, "minor", seconds=40.0)])}, SR)
    assert steady.confidence == keylib.level(steady.strength)
    assert moving.confidence == "low"  # three keys in thirds: the song's own holds over a third of it


def test_the_full_mix_disagreeing_lowers_one_level_and_stem_votes_do_not():
    a = chords_signal(9, "minor", seconds=10.0)
    b = chords_signal(2, "minor", seconds=10.0)  # D minor, a fifth away
    with_votes = keylib.analyze({"other": a * 3, "piano": b}, SR)
    assert any(v.key != with_votes.detected for v in with_votes.votes)
    assert with_votes.confidence == keylib.level(with_votes.strength)  # shown in KEY, not counted
    mixed = keylib.analyze({"other": a}, SR, mix=b)
    assert mixed.detected == Key(root=9, mode="minor")
    assert mixed.confidence == keylib.lower(keylib.level(mixed.strength))
    agreed = keylib.analyze({"other": a}, SR, mix=a)
    assert agreed.confidence == keylib.level(agreed.strength)


def test_drums_and_silent_stems_do_not_vote():
    a = chords_signal(4, "minor", seconds=8.0)
    noise = np.random.default_rng(0).standard_normal(len(a)).astype(np.float32) * 0.3
    result = keylib.analyze({"other": a, "drums": noise, "guitar": a * 1e-4}, SR)
    assert [v.stem for v in result.votes] == ["other"]


def test_override_changes_the_key_renders_use_and_comes_back():
    a = chords_signal(9, "minor", seconds=8.0)
    result = keylib.analyze({"other": a}, SR)
    over = keylib.with_override(result, Key(root=0, mode="major"))
    assert over.key == Key(root=0, mode="major") and over.detected == result.detected
    assert over.camelot == "8B" and over.override == Key(root=0, mode="major")
    back = keylib.with_override(over, None)
    assert back.key == result.detected and back.override is None and back.camelot == "8A"


# -- the numpy chain against Essentia ------------------------------------------------------------------------------
# Synthesized at KEY_SR, so both chains read the same samples. Seeds are fixed: numpy's generator gives the same noise
# on every platform.

def _t(seconds: float) -> np.ndarray:
    return np.arange(int(keylib.KEY_SR * seconds)) / keylib.KEY_SR


def _hz(midi: int) -> float:
    return 440.0 * 2 ** ((midi - 69) / 12)


def pad_c_minor(seconds: float = 12.0) -> np.ndarray:
    """C minor triad in two octaves, each voice swelling at its own rate."""
    t = _t(seconds)
    out = np.zeros_like(t)
    for midi in (48, 51, 55, 60, 63, 67):
        out += 0.2 * np.sin(2 * np.pi * _hz(midi) * t + midi) * (0.6 + 0.4 * np.sin(2 * np.pi * 0.3 * t + midi))
    return out.astype(np.float32)


def arpeggio_a_minor(seconds: float = 12.0, noise: float = 0.02, decay: float | None = None) -> np.ndarray:
    """A minor arpeggio of 6-harmonic notes, a quarter second each with a short release, over a noise floor (none:
    the notes alone; `decay`: each note fading from its start)."""
    t = _t(seconds)
    out = np.zeros_like(t)
    notes, step, release = [57, 60, 64, 69, 72, 64], 0.25, 0.15
    for i in range(int(seconds / step)):
        a = int(i * step * keylib.KEY_SR)
        b = min(len(t), int(((i + 1) * step + release) * keylib.KEY_SR))
        tt = t[a:b] - t[a]
        env = np.minimum(1.0, tt / 0.01) * np.where(tt < step, 1.0, np.exp(-(tt - step) / (release / 4)))
        if decay:
            env = env * np.exp(-tt * decay)
        for h in range(1, 7):
            out[a:b] += 0.3 / h * np.sin(2 * np.pi * _hz(notes[i % len(notes)]) * h * tt + h) * env
    if noise:
        out += noise * np.random.default_rng(1).standard_normal(len(t))
    return out.astype(np.float32)


def noise_g_major(seconds: float = 12.0) -> np.ndarray:
    """White noise under a G major chord of 4-harmonic voices."""
    t = _t(seconds)
    out = 0.05 * np.random.default_rng(1).standard_normal(len(t))
    for midi in (43, 55, 59, 62, 67):
        for h in range(1, 5):
            out += 0.15 / h * np.sin(2 * np.pi * _hz(midi) * h * t)
    return out.astype(np.float32)


def song(root: int, mode: str) -> np.ndarray:
    return keylib._resample(chords_signal(root, mode, seconds=10.0), SR)


SIGNALS = {"C minor pad": pad_c_minor, "A minor arpeggio": arpeggio_a_minor, "noise + G major": noise_g_major,
           "song C minor": lambda: song(0, "minor"), "song G major": lambda: song(7, "major"),
           "song F# minor": lambda: song(6, "minor")}


def per_frame(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """|a - b| per frame, both divided by a's frame peak."""
    peak = np.maximum(a.max(axis=1, keepdims=True), 1e-30)
    return np.abs(a / peak - b / peak).max(axis=1)


@needs_essentia
@pytest.mark.parametrize("name", SIGNALS)
def test_the_numpy_chain_gives_essentias_hpcp_frame_by_frame_and_its_key(name, monkeypatch):
    x = SIGNALS[name]()
    ours, theirs = keylib._hpcp_frames_numpy(x), keylib._hpcp_frames_essentia(x)
    assert ours.shape == theirs.shape and len(ours) > 100
    assert per_frame(theirs, ours).max() <= 1e-4
    key, strength = keylib._winner(keylib._gate(theirs.mean(axis=0)))
    monkeypatch.setattr(keylib, "_essentia", lambda: None)
    assert keylib._winner(keylib._gate(ours.mean(axis=0))) == (key, pytest.approx(strength, abs=1e-4))


def _essentia_spectra(x: np.ndarray) -> np.ndarray:
    import essentia.standard as es
    window, spectrum = es.Windowing(type="hann", size=keylib.FRAME), es.Spectrum(size=keylib.FRAME)
    return np.array([spectrum(window(f)) for f in es.FrameGenerator(x, frameSize=keylib.FRAME,
                                                                      hopSize=keylib.FRAME)], dtype=np.float64)


@needs_essentia
@pytest.mark.parametrize("name", [*SIGNALS, "bare decaying arpeggio"])
def test_after_the_fft_every_stage_is_essentias(name):
    """Fed Essentia's own spectra, peaks, whitening and HPCP land within 1e-5 of Essentia's on every frame. From
    the audio, a bare arpeggio (no noise floor) can differ by 1e-3 on a frame: its leakage peaks sit just over the
    1e-4 floor, where Essentia's float32 FFT moves their interpolated frequency by 0.005 Hz, and whitening lifts
    them to the frame's level. The spectra themselves agree within 5e-7 of each frame's peak."""
    x = arpeggio_a_minor(noise=0.0, decay=6.0) if name == "bare decaying arpeggio" else SIGNALS[name]()
    spectra = _essentia_spectra(x)
    ours = np.concatenate(list(keylib._spectrum(block) for block in keylib._frames(x)))
    assert np.abs(ours - spectra).max(axis=1).max() <= 1e-6 * spectra.max()
    freqs, mags = keylib._spectral_peaks(spectra)
    hpcp = keylib._hpcp_of_peaks(freqs, keylib._whiten(spectra, freqs, mags))
    assert per_frame(keylib._hpcp_frames_essentia(x), hpcp).max() <= 1e-5


def _crafted_spectra() -> dict[str, np.ndarray]:
    """Spectra that walk PeakDetection's corners: plateaus, equal tops, the first bin, the next-to-last bin, the
    stop past 3500 Hz, the floor, more than 60 peaks."""
    n, rng = keylib.FRAME // 2 + 1, np.random.default_rng(5)
    out = {"noise, more than 60 peaks": np.abs(rng.standard_normal(n)) * 1e-2, "silence": np.zeros(n)}
    a = np.full(n, 1e-5)
    for c, v in ((10, 0.5), (40, 0.5), (80, 0.3), (120, 0.5)):
        a[c - 1:c + 4] = [v / 2, v, v, v, v / 2]
    out["plateaus with equal tops"] = a
    a = np.full(n, 1e-5)
    a[3:5], a[19:22] = [0.2, 0.1], [0.1, 0.3, 0.1]
    out["a peak at the first bin"] = a
    a = np.full(n, 1e-6)
    a[49:52], a[n - 3:] = [0.2, 0.4, 0.1], [0.1, 0.3, 0.05]
    out["a top at the next-to-last bin"] = a
    b = a.copy()
    b[999:1002] = [0.1, 0.2, 0.1]
    out["a peak past 3500 Hz stops the walk"] = b
    k = int(keylib.MAX_HZ / keylib.SCALE)
    a = np.full(n, 1e-6)
    a[99:102], a[k - 1:k + 2] = [0.1, 0.3, 0.2], [0.2, 0.5, 0.45]
    out["interpolated past 3500 Hz"] = a
    b = a.copy()
    b[k + 1] = 0.1
    out["interpolated under 3500 Hz"] = b
    a = np.full(n, 1e-3)
    a[3:7], a[30:35], a[60:66] = [0.2, 0.2, 0.2, 0.1], [0.5, 0.4, 0.4, 0.4, 0.2], [0.1, 0.3, 0.3, 0.6, 0.6, 0.2]
    out["plateaus after a fall, before a rise, at the start"] = a
    a = np.full(n, 1e-6)
    a[200], a[300] = 5e-5, 2e-4
    out["under the floor"] = a
    for s in range(3):
        out[f"quantised walk {s}"] = np.round(np.abs(np.cumsum(rng.standard_normal(n))) * 4) / 400 + 1e-4
    return {name: v.astype(np.float32) for name, v in out.items()}


@needs_essentia
def test_spectral_peaks_walk_like_essentias():
    import essentia.standard as es
    peaks = es.SpectralPeaks(orderBy="magnitude", magnitudeThreshold=keylib.PEAK_FLOOR, minFrequency=keylib.MIN_HZ,
                             maxFrequency=keylib.MAX_HZ, maxPeaks=keylib.MAX_PEAKS, sampleRate=keylib.KEY_SR)
    for name, spectrum in _crafted_spectra().items():
        freqs, mags = peaks(spectrum)
        ours_f, ours_m = keylib._spectral_peaks(spectrum.astype(np.float64)[None])
        found = np.isfinite(ours_f[0])
        assert found.sum() == len(freqs), name
        assert ours_f[0][found] == pytest.approx(freqs, rel=1e-5, abs=1e-3), name
        assert ours_m[0][found] == pytest.approx(mags, rel=1e-5, abs=1e-9), name


@needs_essentia
def test_whitening_hpcp_and_key_are_essentias():
    import essentia.standard as es
    white = es.SpectralWhitening(maxFrequency=keylib.MAX_HZ, sampleRate=keylib.KEY_SR)
    hpcp = es.HPCP(bandPreset=False, harmonics=4, maxFrequency=keylib.MAX_HZ, minFrequency=keylib.MIN_HZ,
                   nonLinear=False, normalized="none", referenceFrequency=keylib.REFERENCE_HZ,
                   sampleRate=keylib.KEY_SR, size=12, weightType="cosine", windowSize=1.0, maxShifted=False)
    key = es.Key(profileType="edmm", usePolyphony=False, useThreeChords=False, numHarmonics=4, slope=0.6, pcpSize=12)
    rng = np.random.default_rng(11)
    for trial in range(200):
        spectrum = (np.abs(rng.standard_normal(keylib.FRAME // 2 + 1)) * 10 ** rng.uniform(-4, 0, keylib.FRAME // 2 + 1))
        count = int(rng.integers(1, keylib.MAX_PEAKS + 1))
        freqs = np.sort(rng.uniform(20, 3600, count))
        if trial % 3 == 0:
            freqs[-1] = 22039.0  # the next-to-last bin's peak: kept as it is, out of the HPCP's band
        mags = 10 ** rng.uniform(-4, 0, count)
        spectrum, freqs, mags = (v.astype(np.float32) for v in (spectrum, freqs, mags))
        theirs = white(spectrum, freqs, mags)
        ours = keylib._whiten(spectrum.astype(np.float64)[None], freqs.astype(np.float64)[None],
                              mags.astype(np.float64)[None])[0]
        assert ours == pytest.approx(theirs, rel=1e-5, abs=1e-12)
        ours_h = keylib._hpcp_of_peaks(freqs.astype(np.float64)[None], theirs.astype(np.float64)[None])
        assert per_frame(hpcp(freqs, theirs).astype(np.float64)[None], ours_h).max() <= 1e-3  # float32 log2 near a bin edge
    for _ in range(1000):
        pcp = keylib._gate(rng.random(12) ** 3)
        name, scale, strength, _ = key(pcp.astype(np.float32))
        ours_k, ours_s = keylib._key_numpy(pcp)
        assert ours_k == Key(root=keylib.ESSENTIA_ROOTS[name], mode=scale)
        assert ours_s == pytest.approx(strength, abs=1e-5)
    assert key(np.zeros(12, np.float32))[:3] == ("A", "minor", 0.0)
    assert keylib._key_numpy(np.zeros(12)) == (Key(root=9, mode="minor"), 0.0)


# Essentia's answers for SIGNALS, kept in a file so the numpy chain is checked against them where Essentia does not
# install (Windows). `uv run --directory engine python tests/test_key.py` writes it again.

def essentia_answers() -> dict:
    out = {}
    for name, make in SIGNALS.items():
        frames = keylib._hpcp_frames_essentia(make())
        mean = frames.mean(axis=0)
        key, strength = keylib._winner(keylib._gate(mean))
        out[name] = {"frames": len(frames), "meanHpcp": [round(float(v), 7) for v in mean / mean.max()],
                     "key": key.dump(), "strength": round(strength, 6)}
    return out


@needs_essentia
def test_the_stored_essentia_answers_are_current():
    stored = json.loads(ANSWERS.read_text(encoding="utf-8"))
    fresh = essentia_answers()
    assert stored.keys() == fresh.keys()
    for name in fresh:
        assert stored[name]["key"] == fresh[name]["key"] and stored[name]["frames"] == fresh[name]["frames"], name
        assert stored[name]["meanHpcp"] == pytest.approx(fresh[name]["meanHpcp"], abs=1e-6), name
        assert stored[name]["strength"] == pytest.approx(fresh[name]["strength"], abs=1e-5), name


@pytest.mark.parametrize("name", SIGNALS)
def test_the_numpy_chain_gives_essentias_stored_answers(name, monkeypatch):
    """Everywhere, Windows included: the numpy chain's mean HPCP, key and strength are Essentia's."""
    monkeypatch.setattr(keylib, "_essentia", lambda: None)
    stored = json.loads(ANSWERS.read_text(encoding="utf-8"))[name]
    frames = keylib.hpcp_frames(SIGNALS[name]())
    mean = frames.mean(axis=0)
    assert len(frames) == stored["frames"]
    assert mean / mean.max() == pytest.approx(stored["meanHpcp"], abs=1e-4)
    key, strength = keylib._winner(keylib._gate(mean))
    assert key == Key(**stored["key"]) and strength == pytest.approx(stored["strength"], abs=1e-4)


if __name__ == "__main__":
    if not keylib.essentia_available():
        sys.exit("Essentia is not installed: the answers come from it")
    ANSWERS.parent.mkdir(parents=True, exist_ok=True)
    ANSWERS.write_text(json.dumps(essentia_answers()) + "\n", encoding="utf-8")
    print(f"wrote {ANSWERS}")
