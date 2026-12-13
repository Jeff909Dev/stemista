"""The song's key (docs/design.md, "Analysis"), its Camelot code and label, and the key-lock shift.

Detection is Essentia's KeyExtractor with the "edmm" profile (chosen on a 2,589-track DJ library)
on the harmonic stems summed, plus one vote per harmonic stem (shown, not counted). It and its confidence rule
(`confidence`) were measured against rekordbox on 154 tracks of a DJ library. KeyExtractor's own chain is run step by step
(FrameCutter 4096/4096, Hann, Spectrum, SpectralPeaks, SpectralWhitening, HPCP 12, mean, peak-normalised, gated at
0.2, Key with polyphony off): the same answer (tests/test_key.py checks it against KeyExtractor), plus the mean
HPCP for the chroma and the runner-up key, which KeyExtractor does not give.

edmm's major profile is flat, so edmm always answers minor ("it will report major modes as minor", Essentia's
docs): a major song comes back as its relative minor, which the key-lock shift treats the same. The runner-up is
scored over all 24 keys, the minors with edmm's minor profile and the majors with edma's major profile (the corpus
profile edmm flattened), so the alternative is often the relative major.

Without Essentia (no wheel for the platform), the same chain runs in numpy: a peak-picked chroma with 4
subharmonics and the same profile correlation. tests/test_key.py runs both.
"""
from __future__ import annotations

import logging

import numpy as np

from .models import Key, KeyAlternative, KeyResult, KeyVote

log = logging.getLogger("stemista.key")

NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
ESSENTIA_ROOTS = {"A": 9, "Bb": 10, "B": 11, "C": 0, "C#": 1, "D": 2, "Eb": 3, "E": 4, "F": 5, "F#": 6, "G": 7,
                  "Ab": 8, "A#": 10, "Db": 1, "D#": 3, "Gb": 6, "G#": 8}
KEY_SR = 44100  # KeyExtractor's default rate; the thresholds were measured at it
HIGH, MEDIUM = 0.85, 0.75  # on strength: on the 2,589-track library, 0.85 and up agrees with rekordbox 90 %
STABLE_HIGH, STABLE_LOW = 0.8, 0.5  # share of the song's segments whose key is the song's
VOTE_FLOOR = 0.05  # a stem quieter than this share of the loudest harmonic stem's RMS does not vote

# Essentia's profiles (src/algorithms/tonal/key.cpp), index 0 = the tonic.
EDMM_MINOR = np.array([0.17235348, 0.04, 0.0761009, 0.12, 0.05621498, 0.08527853, 0.0497915, 0.13451001,
                       0.07458916, 0.05003023, 0.09187879, 0.05545106])
EDMA_MAJOR = np.array([0.16519551, 0.04749026, 0.08293076, 0.06687112, 0.09994645, 0.09274123, 0.05294487,
                       0.13159476, 0.05218986, 0.07443653, 0.06940723, 0.0642515])


# -- Camelot, labels and the shift (shared/golden/camelot.json, key-shift.json) ----------------------------------

def camelot(key: Key) -> str:
    n = (key.root * 7 + (5 if key.mode == "minor" else 8)) % 12 or 12
    return f"{n}{'A' if key.mode == 'minor' else 'B'}"


def label(key: Key) -> str:
    return f"{NAMES[key.root]} {'MIN' if key.mode == 'minor' else 'MAJ'}"


def shift(source: Key, target: Key) -> int:
    """Semitones from the song's key to the target (the key match): same mode to the target's root, major to
    minor to the target's relative major, minor to major to its relative minor; the shortest move, in [-6, +5]."""
    if source.mode == target.mode:
        root = target.root
    elif source.mode == "major":
        root = target.root + 3
    else:
        root = target.root + 9
    move = (root - source.root) % 12
    return move - 12 if move > 5 else move


# -- detection -------------------------------------------------------------------------------------------------

def _resample(x: np.ndarray, sr: int) -> np.ndarray:
    if sr == KEY_SR:
        return x.astype(np.float32)
    import soxr
    return soxr.resample(x.astype(np.float32), sr, KEY_SR).astype(np.float32)


def hpcp_frames(x: np.ndarray) -> np.ndarray:
    """KeyExtractor's chain frame by frame: (frames, 12) HPCP, A first, of a mono signal at KEY_SR."""
    try:
        return _hpcp_frames_essentia(x)
    except ImportError:
        return _hpcp_frames_numpy(x)


def _hpcp_essentia(x: np.ndarray) -> np.ndarray:
    frames = _hpcp_frames_essentia(x)
    return frames.mean(axis=0) if len(frames) else np.zeros(12)


def _hpcp_frames_essentia(x: np.ndarray) -> np.ndarray:
    """KeyExtractor's chain up to the HPCP of every frame (12 bins, A first, as Essentia orders them)."""
    import essentia.standard as es
    window = es.Windowing(type="hann", size=4096)
    spectrum = es.Spectrum(size=4096)
    peaks = es.SpectralPeaks(orderBy="magnitude", magnitudeThreshold=1e-4, minFrequency=25, maxFrequency=3500,
                             maxPeaks=60, sampleRate=KEY_SR)
    white = es.SpectralWhitening(maxFrequency=3500, sampleRate=KEY_SR)
    hpcp = es.HPCP(bandPreset=False, harmonics=4, maxFrequency=3500, minFrequency=25, nonLinear=False,
                   normalized="none", referenceFrequency=440, sampleRate=KEY_SR, size=12, weightType="cosine",
                   windowSize=1.0, maxShifted=False)
    frames = []
    for frame in es.FrameGenerator(x, frameSize=4096, hopSize=4096):
        spec = spectrum(window(frame))
        freqs, mags = peaks(spec)
        mags = white(spec, freqs, mags)
        frames.append(hpcp(freqs, mags))
    return np.array(frames, dtype=np.float64).reshape(-1, 12)


def _hpcp_numpy(x: np.ndarray) -> np.ndarray:
    frames = _hpcp_frames_numpy(x)
    return frames.mean(axis=0) if len(frames) else np.zeros(12)


def _hpcp_frames_numpy(x: np.ndarray) -> np.ndarray:
    """The same HPCP without Essentia: spectral peaks of 4096-sample Hann frames between 25 Hz and 3.5 kHz,
    each adding its squared magnitude to its pitch class and to its 2nd-4th subharmonics' (weights 0.6^h), spread
    with a cosine over one semitone. A first, like Essentia's."""
    n = 4096
    win = np.hanning(n)
    freqs = np.fft.rfftfreq(n, 1 / KEY_SR)
    band = (freqs >= 25) & (freqs <= 3500)
    out = []
    for start in range(0, max(0, len(x) - n) + 1, n):
        mag = np.abs(np.fft.rfft(x[start:start + n] * win))
        m = mag.copy()
        m[~band] = 0
        is_peak = (m[1:-1] > m[:-2]) & (m[1:-1] >= m[2:]) & (m[1:-1] > 1e-4 * (m.max() + 1e-12))
        idx = np.flatnonzero(is_peak) + 1
        if len(idx) == 0:
            out.append(np.zeros(12))
            continue
        idx = idx[np.argsort(m[idx])[::-1][:60]]
        a, b, c = mag[idx - 1], mag[idx], mag[idx + 1]
        den = a - 2 * b + c
        d = np.where(den != 0, 0.5 * (a - c) / np.where(den != 0, den, 1), 0.0)
        f = (idx + d) * KEY_SR / n
        frame = np.zeros(12)
        for h in range(1, 5):
            semis = 12 * np.log2(f / h / 440.0)
            nearest = np.round(semis)
            weight = np.cos(np.pi * (semis - nearest)) ** 2 * (0.6 ** (h - 1)) * b * b
            np.add.at(frame, nearest.astype(np.int64) % 12, weight)
        out.append(frame)
    return np.array(out, dtype=np.float64).reshape(-1, 12)


def _hpcp(x: np.ndarray) -> np.ndarray:
    try:
        return _hpcp_essentia(x)
    except ImportError:
        return _hpcp_numpy(x)


def _correlations(pcp_a: np.ndarray) -> np.ndarray:
    """(24,) Pearson correlation of a gated pcp (A first) with every key: index root for minor, 12 + root for major."""
    pcp = np.roll(pcp_a, -3)  # C first
    out = np.zeros(24)
    for mode, profile in ((0, EDMM_MINOR), (1, EDMA_MAJOR)):
        for root in range(12):
            p = np.roll(profile, root)
            a, b = pcp - pcp.mean(), p - p.mean()
            den = np.sqrt((a * a).sum() * (b * b).sum())
            out[mode * 12 + root] = float((a * b).sum() / den) if den > 0 else 0.0
    return out


def _gate(mean_hpcp: np.ndarray) -> np.ndarray:
    peak = mean_hpcp.max()
    if peak <= 0:
        return mean_hpcp
    p = mean_hpcp / peak
    return np.where(p < 0.2, 0.0, p)


def _winner(pcp_a: np.ndarray) -> tuple[Key, float]:
    """Essentia's Key on the gated pcp; without Essentia, the best minor of the edmm correlation (edmm never
    answers major)."""
    try:
        import essentia.standard as es
        name, scale, strength, _ = es.Key(profileType="edmm", usePolyphony=False, useThreeChords=False,
                                          numHarmonics=4, slope=0.6, pcpSize=12)(pcp_a.astype(np.float32))
        return Key(root=ESSENTIA_ROOTS[name], mode="major" if scale == "major" else "minor"), float(strength)
    except ImportError:
        corr = _correlations(pcp_a)[:12]
        root = int(np.argmax(corr))
        return Key(root=root, mode="minor"), float(corr[root])


def essentia_available() -> bool:
    try:
        import essentia.standard  # noqa: F401
        return True
    except ImportError:
        return False


def detect_one(x: np.ndarray, sr: int) -> tuple[Key, float, np.ndarray, np.ndarray]:
    """(key, strength, mean HPCP with A first, the 24 correlations) of a mono signal."""
    mean = _hpcp(_resample(x, sr))
    pcp = _gate(mean)
    key, strength = _winner(pcp)
    return key, strength, mean, _correlations(pcp)


SEGMENT_S = 30.0  # the song is also read in segments this long, to see whether its key holds


def stability(frames: np.ndarray, key: Key, seconds: float = SEGMENT_S) -> float:
    """Share of the song's segments (weighted by their HPCP energy) whose own key is `key`: 1 when the whole song
    agrees, low when the key moves or the harmony is ambiguous."""
    per = max(1, int(seconds * KEY_SR / 4096))
    agree = total = 0.0
    for a in range(0, len(frames), per):
        seg = frames[a:a + per]
        if len(seg) < per // 3:
            continue
        w = float(seg.sum())
        if w <= 0:
            continue
        total += w
        if _winner(_gate(seg.mean(axis=0)))[0] == key:
            agree += w
    return agree / total if total > 0 else 0.0


def level(strength: float) -> str:
    return "high" if strength >= HIGH else "medium" if strength >= MEDIUM else "low"


def lower(confidence: str) -> str:
    return {"high": "medium", "medium": "low", "low": "low"}[confidence]


def confidence(strength: float, stable: float, mix_agrees: bool | None) -> str:
    """How far to trust the key (measured 2026-12-12). Strength bands at MEDIUM and HIGH; "high" also
    needs the key to hold over STABLE_HIGH of the song's segments; a song whose key holds over less than
    STABLE_LOW, or whose full mix reads another key, comes down one level each."""
    lv = level(strength)
    if lv == "high" and stable < STABLE_HIGH:
        lv = "medium"
    if stable < STABLE_LOW:
        lv = lower(lv)
    if mix_agrees is False:
        lv = lower(lv)
    return lv


def analyze(stems: dict[str, np.ndarray], sr: int, override: Key | None = None,
            mix: np.ndarray | None = None) -> KeyResult:
    """The key of the harmonic stems (every stem but drums) summed, each (frames, channels) or mono; `mix` (the
    source) is read too, as a second opinion for the confidence."""
    harmonic = {s: (a.mean(axis=1) if a.ndim == 2 else a) for s, a in stems.items() if s != "drums"}
    if not harmonic:
        raise ValueError("no harmonic stems")
    total = np.sum(list(harmonic.values()), axis=0)
    frames = hpcp_frames(_resample(total, sr))
    mean = frames.mean(axis=0) if len(frames) else np.zeros(12)
    pcp = _gate(mean)
    detected, strength = _winner(pcp)
    corr = _correlations(pcp)
    win = detected.root + (12 if detected.mode == "major" else 0)
    ranked = [i for i in np.argsort(corr)[::-1] if i != win]
    alternative = None
    if ranked:
        i = int(ranked[0])
        alternative = KeyAlternative(key=Key(root=i % 12, mode="major" if i >= 12 else "minor"),
                                     strength=round(float(corr[i]), 4))
    rms = {s: float(np.sqrt(np.mean(a.astype(np.float64) ** 2))) for s, a in harmonic.items()}
    loudest = max(rms.values()) if rms else 0.0
    votes = []  # shown in KEY; they no longer move the confidence (the report: today's rule put 55 % of songs low)
    for stem, audio in harmonic.items():
        if loudest <= 0 or rms[stem] < VOTE_FLOOR * loudest:
            continue
        k, s, _, _ = detect_one(audio, sr)
        votes.append(KeyVote(stem=stem, key=k, strength=round(s, 4)))
    mix_agrees = None
    if mix is not None:
        mono = mix.mean(axis=1) if mix.ndim == 2 else mix
        mix_agrees = detect_one(mono, sr)[0] == detected
    level_ = confidence(strength, stability(frames, detected), mix_agrees)
    peak = mean.max()
    chroma = np.roll(mean / peak if peak > 0 else mean, -3)  # Essentia's bins start at A; the chroma starts at C
    key = override or detected
    return KeyResult(key=key, detected=detected, camelot=camelot(key), strength=round(strength, 4),
                     confidence=level_, alternative=alternative, votes=votes,
                     chroma=[round(float(v), 3) for v in chroma], override=override)


def with_override(result: KeyResult, override: Key | None) -> KeyResult:
    key = override or result.detected
    return result.model_copy(update={"key": key, "override": override, "camelot": camelot(key)})
