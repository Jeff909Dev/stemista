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

Essentia has no wheel for Windows. There the same chain runs in numpy (the "Essentia's chain in numpy" section):
a port of the algorithms it uses, as `_hpcp_frames_essentia` and `_winner` configure them, from Essentia's own
source (https://github.com/MTG/essentia, src/algorithms: standard/framecutter, standard/windowing,
standard/spectrum, spectral/spectralpeaks, standard/peakdetection, spectral/spectralwhitening, spectral/hpcp,
tonal/key; Copyright (C) 2006-2021 Music Technology Group - Universitat Pompeu Fabra, AGPL-3.0, the license
Stemista is under). Essentia computes in float32 and the port in float64; tests/test_key.py holds every frame's
HPCP of both within 1e-4 of the frame's peak and the key and strength equal, wherever Essentia imports.
"""
from __future__ import annotations

import logging
import math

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

# The chain's settings (KeyExtractor's defaults), shared by both implementations.
FRAME = 4096  # frame and hop
MIN_HZ, MAX_HZ = 25.0, 3500.0  # SpectralPeaks', SpectralWhitening's and HPCP's band
PEAK_FLOOR = 1e-4  # SpectralPeaks' magnitudeThreshold
MAX_PEAKS = 60
REFERENCE_HZ = 440.0  # HPCP's bin 0 is A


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


def _essentia():
    """essentia.standard, or None where it has no wheel (Windows): the numpy chain stands in."""
    try:
        import essentia.standard as es
    except ImportError:
        return None
    return es


def essentia_available() -> bool:
    return _essentia() is not None


def hpcp_frames(x: np.ndarray) -> np.ndarray:
    """KeyExtractor's chain frame by frame: (frames, 12) HPCP, A first, of a mono signal at KEY_SR."""
    return _hpcp_frames_essentia(x) if essentia_available() else _hpcp_frames_numpy(x)


def _hpcp(x: np.ndarray) -> np.ndarray:
    """The mean HPCP of a mono signal at KEY_SR (zeros when it is empty)."""
    frames = hpcp_frames(x)
    return frames.mean(axis=0) if len(frames) else np.zeros(12)


def _hpcp_frames_essentia(x: np.ndarray) -> np.ndarray:
    """KeyExtractor's chain up to the HPCP of every frame (12 bins, A first, as Essentia orders them)."""
    import essentia.standard as es
    window = es.Windowing(type="hann", size=FRAME)
    spectrum = es.Spectrum(size=FRAME)
    peaks = es.SpectralPeaks(orderBy="magnitude", magnitudeThreshold=PEAK_FLOOR, minFrequency=MIN_HZ,
                             maxFrequency=MAX_HZ, maxPeaks=MAX_PEAKS, sampleRate=KEY_SR)
    white = es.SpectralWhitening(maxFrequency=MAX_HZ, sampleRate=KEY_SR)
    hpcp = es.HPCP(bandPreset=False, harmonics=4, maxFrequency=MAX_HZ, minFrequency=MIN_HZ, nonLinear=False,
                   normalized="none", referenceFrequency=REFERENCE_HZ, sampleRate=KEY_SR, size=12,
                   weightType="cosine", windowSize=1.0, maxShifted=False)
    frames = []
    for frame in es.FrameGenerator(x, frameSize=FRAME, hopSize=FRAME):
        spec = spectrum(window(frame))
        freqs, mags = peaks(spec)
        mags = white(spec, freqs, mags)
        frames.append(hpcp(freqs, mags))
    return np.array(frames, dtype=np.float64).reshape(-1, 12)


def _winner(pcp_a: np.ndarray) -> tuple[Key, float]:
    """Essentia's Key ("edmm", polyphony off) on the gated pcp, A first."""
    es = _essentia()
    if es is None:
        return _key_numpy(pcp_a)
    name, scale, strength, _ = es.Key(profileType="edmm", usePolyphony=False, useThreeChords=False,
                                      numHarmonics=4, slope=0.6, pcpSize=12)(pcp_a.astype(np.float32))
    return Key(root=ESSENTIA_ROOTS[name], mode="major" if scale == "major" else "minor"), float(strength)


# -- Essentia's chain in numpy (see the module's docstring for the source) ---------------------------------------

CHUNK = 256  # frames analysed at once: a few MB of spectra whatever the song's length
SCALE = (KEY_SR / 2) / (FRAME // 2)  # Hz per spectrum bin (PeakDetection: range / (size - 1))
FIRST_BIN = max(0, math.ceil(MIN_HZ / SCALE))  # PeakDetection starts here (rounded up: never under minPosition)
WHITEN_HZ = MAX_HZ * 1.2  # SpectralWhitening's envelope reaches this far
ENVELOPE_STEP = 100.0  # Hz between the envelope's break points (bpfResolution)


def _hann() -> np.ndarray:
    """Windowing(type="hann", normalized=True, symmetric=True): the symmetric Hann, scaled so its area is 2."""
    w = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(FRAME) / (FRAME - 1.0))
    return w * (2.0 / np.abs(w).sum())


def _frames(x: np.ndarray):
    """FrameGenerator(frameSize=hopSize=FRAME) with FrameCutter's defaults (startFromZero=False,
    validFrameThresholdRatio=0, lastFrameToEndOfFile=False): frame k starts at k * FRAME - FRAME // 2 (the first
    is centred on sample 0) and they go on while a frame starts before the end; samples outside the signal are 0.
    Yields (frames, FRAME) float64 blocks of at most CHUNK frames."""
    n = len(x)
    if n == 0:
        return
    half = (FRAME + 1) // 2
    count = -(-(n + half) // FRAME)  # starts -half + k * FRAME < n
    padded = np.zeros(count * FRAME, dtype=np.float64)
    padded[half:half + n] = x
    framed = padded.reshape(count, FRAME)
    for a in range(0, count, CHUNK):
        yield framed[a:a + CHUNK]


def _spectrum(frames: np.ndarray) -> np.ndarray:
    """Windowing (zero-phase: the frame's second half first, which moves no magnitude) and Spectrum: |FFT|,
    FRAME // 2 + 1 bins."""
    windowed = np.roll(frames * _hann(), -(FRAME // 2), axis=1)
    return np.abs(np.fft.rfft(windowed, axis=1))


def _spectral_peaks(spec: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """SpectralPeaks(orderBy="magnitude", magnitudeThreshold=PEAK_FLOOR, minFrequency=MIN_HZ, maxFrequency=MAX_HZ,
    maxPeaks=MAX_PEAKS), i.e. PeakDetection with interpolation, of every frame: (frames, MAX_PEAKS) frequencies and
    magnitudes, loudest first (ties: lower first), NaN past a frame's last peak.

    PeakDetection walks up from FIRST_BIN: the bin itself is a peak (not interpolated) when it is above the next one;
    then every top reached by a rise (a run of equal bins after a rise, ending in a fall) above the threshold is a
    peak: a single bin at the vertex of the parabola through it and its neighbours (on linear magnitudes), a run at
    its centre with its value. The walk stops at the first such peak past MAX_HZ, dropping it; a walk that reaches
    the end without one also takes the next-to-last bin when it is a strict top above the threshold."""
    frames, n = spec.shape
    a = spec
    step = np.sign(np.diff(a, axis=1))  # step[:, i]: a[i + 1] against a[i]
    cols = np.arange(n - 1)
    flat_to = np.minimum.accumulate(np.where(step != 0, cols, n - 1)[:, ::-1], axis=1)[:, ::-1]  # end of a run
    k = np.arange(FIRST_BIN + 1, n - 2)  # where a rise can end in the walk
    j = flat_to[:, k]
    falls = np.take_along_axis(step, np.minimum(j, n - 2), axis=1) < 0
    top = (step[:, k - 1] > 0) & (j <= n - 3) & falls & (a[:, k] > PEAK_FLOOR)
    left, mid, right = a[:, k - 1], a[:, k], a[:, k + 1]
    with np.errstate(divide="ignore", invalid="ignore"):
        delta = 0.5 * ((left - right) / (left - 2 * mid + right))
        run = j != k
        where = np.where(run, (k + j) * 0.5, k + delta)
        value = np.where(run, mid, mid - 0.25 * (left - right) * delta)
    hz = where * SCALE
    past = top & (hz > MAX_HZ)
    stopped = past.any(axis=1)
    stop = np.where(stopped, past.argmax(axis=1), len(k))
    top &= np.arange(len(k)) < stop[:, None]

    first = (a[:, FIRST_BIN] > a[:, FIRST_BIN + 1]) & (a[:, FIRST_BIN] > PEAK_FLOOR)
    i = n - 2
    l2, m2, r2 = a[:, i - 1], a[:, i], a[:, i + 1]
    last = ~stopped & (l2 < m2) & (r2 < m2) & (m2 > PEAK_FLOOR)
    with np.errstate(divide="ignore", invalid="ignore"):
        d2 = 0.5 * ((l2 - r2) / (l2 - 2 * m2 + r2))

    # every candidate in the order of the walk (which is ascending frequency), then the loudest MAX_PEAKS
    hz_all = np.concatenate([np.full((frames, 1), FIRST_BIN * SCALE), hz, ((i + d2) * SCALE)[:, None]], axis=1)
    mag_all = np.concatenate([a[:, FIRST_BIN:FIRST_BIN + 1], value, (m2 - 0.25 * (l2 - r2) * d2)[:, None]], axis=1)
    is_peak = np.concatenate([first[:, None], top, last[:, None]], axis=1)
    mag_all = np.where(is_peak, mag_all, -np.inf)
    order = np.argsort(-mag_all, axis=1, kind="stable")[:, :MAX_PEAKS]
    mags = np.take_along_axis(mag_all, order, axis=1)
    freqs = np.take_along_axis(hz_all, order, axis=1)
    none = ~np.isfinite(mags)
    return np.where(none, np.nan, freqs), np.where(none, np.nan, mags)


def _envelope_weights() -> np.ndarray:
    """SpectralWhitening's envelope as a matrix: row p averages the spectrum's energy around p * ENVELOPE_STEP Hz
    (from 0 to WHITEN_HZ) over the bins [b, e), each weighted by (1 - |i - centre| / half-width) ** 4. The bin
    bounds are computed as Essentia does, in float32 where it is."""
    bins = FRAME // 2 + 1
    nyquist = np.float32(KEY_SR / 2.0)
    rows = []
    p = 0
    while p * ENVELOPE_STEP <= min(WHITEN_HZ, KEY_SR / 2.0):
        f = p * ENVELOPE_STEP
        b = math.trunc(float(np.float32(np.float32(f - max(50.0, f * 0.34)) / nyquist)) * (bins - 1.0) + 0.5)
        e = math.trunc(float(np.float32(np.float32(f + max(50.0, f * 0.58)) / nyquist)) * (bins - 1.0) + 0.5)
        b = min(bins - 1, max(b, 0))
        e = min(bins, max(e, b + 1))
        centre = b / 2.0 + e / 2.0
        half = e - centre
        row = np.zeros(bins)
        i = np.arange(b, e)
        row[b:e] = (1.0 - np.abs(i - centre) / half) ** 4
        rows.append(row)
        p += 1
    return np.array(rows)


ENVELOPE = _envelope_weights()
ENVELOPE_HZ = np.arange(len(ENVELOPE)) * ENVELOPE_STEP


def _db(x: np.ndarray) -> np.ndarray:
    """Essentia's 2 * lin2db(x) of an amplitude: 20 log10(x), -200 under 1e-10."""
    with np.errstate(divide="ignore"):
        return np.where(x < 1e-10, -200.0, 20.0 * np.log10(np.maximum(x, 1e-300)))


def _whiten(spec: np.ndarray, freqs: np.ndarray, mags: np.ndarray) -> np.ndarray:
    """SpectralWhitening(maxFrequency=MAX_HZ): each peak's level against the spectral envelope (linear between its
    break points, the last one repeating the one before), in dB: 0 above it, the difference within 30 dB under it,
    -200 further down, then tilted by -20 dB every 4 kHz; peaks above WHITEN_HZ - ENVELOPE_STEP keep their level.
    Back to linear: 10 ** (dB / 20)."""
    energy = spec[:, :ENVELOPE.shape[1]] ** 2
    num = (energy ** 2) @ ENVELOPE.T
    den = energy @ ENVELOPE.T
    with np.errstate(divide="ignore", invalid="ignore"):
        level = np.where(den != 0, num / den, 0.0)
    level[:, -1] = level[:, -2]
    env_db = _db(np.sqrt(level))
    amp = _db(mags)
    valid = np.isfinite(freqs)
    f = np.where(valid, freqs, 0.0)
    seg = np.clip(np.ceil(f / ENVELOPE_STEP).astype(np.int64) - 1, 0, len(ENVELOPE) - 2)
    y0 = np.take_along_axis(env_db, seg, axis=1)
    y1 = np.take_along_axis(env_db, seg + 1, axis=1)
    env = (f - ENVELOPE_HZ[seg]) * ((y1 - y0) / ENVELOPE_STEP) + y0
    white = np.where(amp > env, 0.0, np.where(amp > env - 30.0, amp - env, -200.0)) - 20.0 * f / 4000.0
    white = np.where(f > WHITEN_HZ - ENVELOPE_STEP, amp, white)
    return np.where(valid, 10.0 ** (white / 20.0), np.nan)


def _harmonics() -> list[tuple[float, float]]:
    """HPCP(harmonics=4)'s table: (semitones under the peak, weight) of each fundamental a peak may belong to. The
    peak itself, its octave and double octave merge into one entry of weight 3; the twelfth (7.02 semitones) weighs
    1, the fifth harmonic (3.86 semitones) 1 / 1.16."""
    table: list[list[float]] = []
    for i in range(5):
        semitone = 12.0 * math.log2(i + 1.0)
        weight = 1.0 / max(1.0, semitone / 12.0 * 0.5)
        while semitone >= 12.0 - 1e-5:
            semitone -= 12.0
        for entry in table:
            if abs(entry[0] - semitone) < 1e-5:
                entry[1] += weight
                break
        else:
            table.append([semitone, weight])
    return [(s, w) for s, w in table]


HARMONICS = _harmonics()


def _hpcp_of_peaks(freqs: np.ndarray, mags: np.ndarray) -> np.ndarray:
    """HPCP(size=12, harmonics=4, weightType="cosine", windowSize=1, referenceFrequency=440, normalized="none",
    bandPreset=False) of every frame's peaks: each peak between MIN_HZ and MAX_HZ adds magnitude^2 * weight^2,
    times cos(pi * distance) to the bins within half a semitone of each fundamental it may belong to. A first."""
    rows, cols = freqs.shape
    out = np.zeros((rows, 12))
    use = np.isfinite(freqs) & (freqs >= MIN_HZ) & (freqs <= MAX_HZ)
    row = np.broadcast_to(np.arange(rows)[:, None], freqs.shape)[use]
    f0, m = freqs[use], mags[use]
    for semitone, weight in HARMONICS:
        bin_f = np.log2(f0 * 2.0 ** (-semitone / 12.0) / REFERENCE_HZ) * 12.0
        lo, hi = np.ceil(bin_f - 0.5), np.floor(bin_f + 0.5)
        for b, take in ((lo, np.ones(len(lo), bool)), (hi, hi > lo)):
            w = np.cos(np.pi * np.abs(bin_f - b)) * m * m * weight * weight
            np.add.at(out, (row[take], b[take].astype(np.int64) % 12), w[take])
    return out


def _hpcp_frames_numpy(x: np.ndarray) -> np.ndarray:
    """`_hpcp_frames_essentia` without Essentia."""
    out = []
    for block in _frames(np.asarray(x, dtype=np.float32)):
        spec = _spectrum(block)
        freqs, mags = _spectral_peaks(spec)
        out.append(_hpcp_of_peaks(freqs, _whiten(spec, freqs, mags)))
    return np.concatenate(out) if out else np.zeros((0, 12))


def _key_numpy(pcp_a: np.ndarray) -> tuple[Key, float]:
    """Key(profileType="edmm", usePolyphony=False, pcpSize=12): the Pearson correlation of the pcp (A first) with
    the minor profile turned to each of the 12 tonics, from A up; the first best wins, with its correlation as the
    strength. edmm's major profile is flat, so its correlation is 0 and minor always wins (a flat pcp gives A minor
    at 0)."""
    pcp = np.asarray(pcp_a, dtype=np.float64)
    a = pcp - pcp.mean()
    b = EDMM_MINOR - EDMM_MINOR.mean()
    den = math.sqrt(float((a * a).sum()) * float((b * b).sum()))
    if den == 0:
        return Key(root=9, mode="minor"), 0.0
    corr = np.array([float((a * np.roll(b, shift)).sum()) / den for shift in range(12)])
    shift = int(np.argmax(corr))
    return Key(root=(shift + 9) % 12, mode="minor"), float(corr[shift])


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
