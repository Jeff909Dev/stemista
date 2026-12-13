"""Drum onsets to the millisecond: where the log energy rises fastest, the start of a hit (as Live puts a sample's
start on its grid line). The grid snaps the beats onto them.

To see where a render moved a hit, `attack` reads the moment its energy reaches ATTACK_DB under its peak, in the
source and in the render alike: the faint start of a rise is the first thing a phase vocoder smears (a stretched
kick's first 20 dB come 2-3 ms early while its body stays put), the -6 dB point is where the hit is heard.
"""
from __future__ import annotations

import numpy as np

HOP_S = 0.0005  # envelope resolution
SMOOTH_S = 0.002  # energy window
LAG_S = 0.002  # the slope is the rise over this span
START_S = 0.00025  # the steepest rise minus half LAG_S reads a hit's start this early, the same for a kick, a
#                     4 ms click, a clap and both (-0.24 to -0.26 ms, spread 0.02 ms): added back
MIN_GAP_S = 0.015  # two onsets are at least this far apart (a flam 26 ms apart is two hits)
FLOOR_DB = 6.0  # an onset rises at least this many dB over LAG_S
HIT_S = 0.015  # an onset's loudness: the loudest of the energy envelope this long after it
AROUND_S = 0.1  # ... compared with the loudest within this much each way
WITHIN_DB = 15.0  # an onset reaches at least this close to its neighbourhood's loudest; a stretcher's pre-echo
#                   (a soft rise ahead of a hit) does not


def envelope(x: np.ndarray, sr: int) -> tuple[np.ndarray, float]:
    """The rise of the log energy per hop (dB over LAG_S), and the hop in seconds."""
    rise, _, hop_s = _levels(x, sr)
    return rise, hop_s


def _levels(x: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray, float]:
    """(rise in dB over LAG_S, log energy in dB, hop in seconds) per hop."""
    x = np.asarray(x, dtype=np.float64)
    if x.ndim == 2:
        x = x.mean(axis=1)
    hop = max(1, int(round(HOP_S * sr)))
    width = max(hop, int(round(SMOOTH_S * sr)))
    c = np.concatenate([[0.0], np.cumsum(x * x)])
    centres = np.arange(0, len(x), hop)
    lo = np.clip(centres - width // 2, 0, len(x))
    hi = np.clip(centres + width // 2, 0, len(x))
    energy = (c[hi] - c[lo]) / np.maximum(1, hi - lo)
    level = 10.0 * np.log10(energy + 1e-12)
    lag = max(1, int(round(LAG_S * sr / hop)))
    rise = np.zeros_like(level)
    rise[lag:] = level[lag:] - level[:-lag]
    return rise, level, hop / sr


def _peak_time(rise: np.ndarray, i: int, hop_s: float) -> float:
    """The peak at index i with parabolic interpolation, as seconds at the middle of the rise."""
    frac = 0.0
    if 0 < i < len(rise) - 1:
        a, b, c = rise[i - 1], rise[i], rise[i + 1]
        den = a - 2 * b + c
        if den < 0:
            frac = float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
    return (i + frac) * hop_s - LAG_S / 2 + START_S


def detect(x: np.ndarray, sr: int, quiet_db: float = -50.0) -> tuple[np.ndarray, np.ndarray]:
    """Onset times (seconds, where the energy rises fastest: a hit's start) and their loudness (dB, the loudest of the
    energy envelope in the HIT_S after), in order. Onsets in passages quieter than `quiet_db` are left out."""
    rise, level, hop_s = _levels(x, sr)
    if len(rise) < 3:
        return np.zeros(0), np.zeros(0)
    x64 = np.asarray(x, dtype=np.float64)
    m = x64.mean(axis=1) if x64.ndim == 2 else x64
    gap = max(1, int(round(MIN_GAP_S / hop_s)))
    from scipy.ndimage import maximum_filter1d
    hit = int(round(HIT_S / hop_s))
    after = maximum_filter1d(level, size=hit, origin=-(hit // 2))  # the window starts at the onset
    around = maximum_filter1d(level, size=2 * int(round(AROUND_S / hop_s)) + 1)
    peak = (rise == maximum_filter1d(rise, size=2 * gap + 1)) & (rise >= FLOOR_DB) & (after >= around - WITHIN_DB)
    idx = np.flatnonzero(peak)
    times, strengths = [], []
    hop = int(round(hop_s * sr))
    last = -1e9
    for i in idx:
        t = _peak_time(rise, int(i), hop_s)
        if t - last < MIN_GAP_S:
            continue
        a = int(i * hop)
        loud = np.abs(m[a:a + int(0.03 * sr)])
        if loud.size == 0 or 20 * np.log10(loud.max() + 1e-12) < quiet_db:
            continue
        times.append(t)
        strengths.append(float(after[i]))
        last = t
    return np.array(times), np.array(strengths)


BEAT_HIT_DB = 10.0  # a beat's hit is at most this much quieter than the song's typical beat hit
ATTACK_DB = -6.0  # a hit is heard when its energy reaches this far under its peak
ENVELOPE_HZ = 1000.0  # the energy envelope that times it is smoothed below this


def energy_envelope(x: np.ndarray, sr: int) -> np.ndarray:
    """The amplitude envelope (sqrt of the energy smoothed below ENVELOPE_HZ, zero-phase: it moves nothing)."""
    from scipy.signal import butter, sosfiltfilt
    m = np.asarray(x, dtype=np.float64)
    if m.ndim == 2:
        m = m.mean(axis=1)
    smooth = butter(2, ENVELOPE_HZ, "lowpass", fs=sr, output="sos")
    return np.sqrt(np.maximum(sosfiltfilt(smooth, m * m), 0.0))


def attack(envelope: np.ndarray, sr: int, at: float, before: float, after: float) -> float | None:
    """When the hit around `at` is heard: the first moment the envelope reaches ATTACK_DB under the hit's peak
    within `before`..`after` seconds of `at` (interpolated between samples). None in silence."""
    a, b = int(round((at - before) * sr)), int(round((at + after) * sr))
    a, b = max(a, 1), min(b, len(envelope))
    if b - a < 2:
        return None
    seg = envelope[a:b]
    peak = float(seg.max())
    if peak <= 0:
        return None
    level = peak * 10 ** (ATTACK_DB / 20)
    i = int(np.argmax(seg >= level))
    frac = 0.0
    if i > 0:
        frac = float((level - seg[i - 1]) / max(seg[i] - seg[i - 1], 1e-20)) - 1.0
    return (a + i + frac) / sr


def beat_loudness(times: np.ndarray, strengths: np.ndarray, beats, window: float = 0.012) -> float:
    """The song's typical beat hit: the median loudness of the loudest hit within `window` of each beat."""
    found = []
    for b in beats:
        lo, hi = np.searchsorted(times, [b - window, b + window])
        if hi > lo:
            found.append(float(strengths[lo:hi].max()))
    return float(np.median(found)) if found else -np.inf


def nearest(times: np.ndarray, strengths: np.ndarray, at: float, window: float = 0.05,
            floor: float = -np.inf) -> float | None:
    """The onset nearest `at` within `window` seconds among those at least `floor` loud, or None."""
    lo, hi = np.searchsorted(times, [at - window, at + window])
    ok = [i for i in range(lo, hi) if strengths[i] >= floor]
    if not ok:
        return None
    return float(times[min(ok, key=lambda i: abs(times[i] - at))])
