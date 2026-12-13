"""Synthesized test music: the fake provider's songs and the test signals. No third-party audio anywhere.

A fake song is a house groove in a given key, its tempo drifting around a centre like a hand-played track: a kick on
every beat (sound starts exactly on the beat), an offbeat bass, chord stabs, a pad, an arpeggio, hats and a
vocal-like formant tone singing phrases, with a two-beat vocal pickup before the first downbeat. Every part is
returned on its own (the fake separation writes them as stems), with the exact beat times.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

SR = 48000

# Chord degrees (semitones above the key's root, triad quality) of a 2-bar-per-chord progression.
MINOR_PROGRESSION = [(0, "min"), (8, "maj"), (3, "maj"), (10, "maj")]  # i VI III VII
MAJOR_PROGRESSION = [(0, "maj"), (7, "maj"), (9, "min"), (5, "maj")]  # I V vi IV
MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10]
MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11]


def drifting_beats(count: int, bpm: float, drift: float, start: float, period_beats: float = 52.0,
                   phase: float = 0.0) -> np.ndarray:
    """`count` beat times from `start`: the tempo of beat interval k is bpm + drift * sin(2 pi k / period)."""
    t = [start]
    for k in range(count - 1):
        t.append(t[-1] + 60.0 / (bpm + drift * math.sin(2 * math.pi * k / period_beats + phase)))
    return np.array(t)


def midi_hz(note: float) -> float:
    return 440.0 * 2 ** ((note - 69) / 12)


def _add(buf: np.ndarray, start_s: float, sig_fn, length_s: float) -> None:
    """Adds sig_fn(t) for t >= 0 seconds after `start_s` (sub-sample exact: t is measured from start_s)."""
    i0 = max(0, int(math.ceil(start_s * SR)))
    i1 = min(len(buf), int(math.ceil((start_s + length_s) * SR)))
    if i1 <= i0:
        return
    t = np.arange(i0, i1) / SR - start_s
    buf[i0:i1] += sig_fn(t)


def kick(t: np.ndarray) -> np.ndarray:
    f = 50 + 110 * np.exp(-t / 0.03)
    phase = 2 * np.pi * np.cumsum(f) / SR
    return 0.9 * np.sin(phase) * np.exp(-t / 0.18) * np.minimum(1.0, t / 0.0005)


def click(t: np.ndarray, freq: float = 3000.0, length: float = 0.004) -> np.ndarray:
    w = np.where(t < length, 0.5 - 0.5 * np.cos(2 * np.pi * t / length), 0.0)
    return np.sin(2 * np.pi * freq * t) * w


def _noise_burst(rng: np.random.Generator, t: np.ndarray, decay: float) -> np.ndarray:
    n = rng.standard_normal(len(t))
    n = np.diff(np.concatenate([[0.0], n]))  # a crude high-pass
    return n * np.exp(-t / decay)


def _tone(t: np.ndarray, hz: float, harmonics: int, decay: float, bright: float = 0.6) -> np.ndarray:
    out = np.zeros_like(t)
    for h in range(1, harmonics + 1):
        if hz * h > 12000:
            break
        out += (bright ** (h - 1)) * np.sin(2 * np.pi * hz * h * t)
    return out * np.exp(-t / decay)


def chord_notes(root: int, quality: str, octave: int = 4) -> list[int]:
    base = 12 * (octave + 1) + root
    third = 3 if quality == "min" else 4
    return [base, base + third, base + 7]


def formant_voice(t: np.ndarray, f0: np.ndarray, formants=((800, 80), (1150, 90), (2900, 120))) -> np.ndarray:
    """A sung vowel: harmonics of f0 (an array, per sample) weighted by resonances at the formants (Hz, bandwidth)."""
    phase = 2 * np.pi * np.cumsum(f0) / SR
    out = np.zeros_like(t)
    top = int(6000 / max(80.0, float(f0.min())))
    for h in range(1, top + 1):
        fh = f0 * h
        amp = sum(1.0 / (1.0 + ((fh - fc) / bw) ** 2) for fc, bw in formants) + 0.02
        out += amp / h ** 0.5 * np.sin(h * phase)
    return out / max(1e-9, np.abs(out).max())


@dataclass
class FakeSong:
    beats: np.ndarray  # every beat, pickup included
    downbeats: np.ndarray
    first: int  # index of the first downbeat in `beats`
    parts: dict[str, np.ndarray] = field(default_factory=dict)  # name -> (frames, 2) float32
    root: int = 9
    mode: str = "minor"

    @property
    def mix(self) -> np.ndarray:
        return np.sum(list(self.parts.values()), axis=0).astype(np.float32)

    def stems(self, layout: int) -> dict[str, np.ndarray]:
        p = self.parts
        if layout == 6:
            return {"vocals": p["vocals"], "drums": p["drums"], "bass": p["bass"], "piano": p["stabs"],
                    "guitar": p["arp"], "other": p["pad"]}
        return {"vocals": p["vocals"], "drums": p["drums"], "bass": p["bass"],
                "other": (p["stabs"] + p["arp"] + p["pad"]).astype(np.float32)}


def fake_song(root: int = 9, mode: str = "minor", bars: int = 40, bpm: float = 123.6, drift: float = 0.4,
              pickup_beats: int = 2, start: float = 0.25, tail: float = 2.0, seed: int = 7) -> FakeSong:
    rng = np.random.default_rng(seed)
    count = pickup_beats + bars * 4 + 1
    beats = drifting_beats(count, bpm, drift, start)
    first = pickup_beats
    duration = beats[-1] + tail
    n = int(math.ceil(duration * SR))
    parts = {name: np.zeros(n) for name in ("vocals", "drums", "bass", "stabs", "arp", "pad")}
    progression = MINOR_PROGRESSION if mode == "minor" else MAJOR_PROGRESSION
    scale = MINOR_SCALE if mode == "minor" else MAJOR_SCALE

    def beat_time(k: float) -> float:  # song beat k (0 = first downbeat), fractional between beats
        i = first + k
        lo = int(math.floor(i))
        lo = min(max(lo, 0), len(beats) - 2)
        return float(beats[lo] + (i - lo) * (beats[lo + 1] - beats[lo]))

    for k in range(bars * 4):
        bar, pos = divmod(k, 4)
        t = beat_time(k)
        _add(parts["drums"], t, kick, 0.45)
        _add(parts["drums"], beat_time(k + 0.5), lambda x: 0.18 * _noise_burst(rng, x, 0.025), 0.12)
        if pos in (1, 3):
            _add(parts["drums"], t, lambda x: 0.3 * _noise_burst(rng, x, 0.06), 0.25)
        degree, quality = progression[(bar // 2) % len(progression)]
        chord_root = (root + degree) % 12
        bass_note = 12 * 2 + chord_root + (12 if chord_root < 4 else 0)
        _add(parts["bass"], beat_time(k + 0.5), lambda x, f=midi_hz(bass_note): 0.35 * _tone(x, f, 6, 0.12, 0.5), 0.2)
        if pos in (1, 3):
            for note in chord_notes(chord_root, quality, 4):
                _add(parts["stabs"], beat_time(k + 0.5),
                     lambda x, f=midi_hz(note): 0.12 * _tone(x, f, 8, 0.09, 0.55), 0.25)
        if 8 <= bar < 32:
            notes = chord_notes(chord_root, quality, 5)
            for e in range(2):
                note = notes[(2 * pos + e) % 3]
                _add(parts["arp"], beat_time(k + 0.5 * e), lambda x, f=midi_hz(note): 0.06 * _tone(x, f, 5, 0.07), 0.2)
        if pos == 0 and bar % 2 == 0:
            length = beat_time(k + 8) - t
            for note in chord_notes(chord_root, quality, 3):
                f = midi_hz(note)
                _add(parts["pad"], t, lambda x, f=f, L=length: 0.035 * np.sin(2 * np.pi * f * x)
                     * np.minimum(1, x / 0.3) * np.minimum(1, np.maximum(0, (L - x) / 0.3)), length)

    # The vocal: phrases on bars 5-8, 13-16, 21-24 and 29-32 (1-based), plus a two-beat pickup before bar 1.
    phrases = [(-pickup_beats, 0)] + [(4 * b0, 4 * (b0 + 4) - 1) for b0 in (4, 12, 20, 28) if b0 + 4 <= bars]
    melody_steps = [0, 2, 4, 2, 0, 4, 3, 1]
    for p, (k0, k1) in enumerate(phrases):
        t0, t1 = beat_time(k0), beat_time(k1)
        i0, i1 = int(math.ceil(t0 * SR)), min(n, int(math.ceil(t1 * SR)))
        t = np.arange(i0, i1) / SR
        f0 = np.zeros(len(t))
        for j, tt in enumerate(np.linspace(0, 1, 8, endpoint=False)):
            a = int(tt * len(t))
            b = int((tt + 1 / 8) * len(t))
            degree = scale[(melody_steps[(j + p) % 8]) % 7]
            f0[a:b] = midi_hz(12 * 5 + root + degree)
        f0 = np.convolve(f0, np.ones(480) / 480, mode="same")
        f0[f0 < 80] = midi_hz(12 * 5 + root)
        f0 *= 1 + 0.006 * np.sin(2 * np.pi * 5.5 * t)
        env = np.minimum(1, (t - t0) / 0.02) * np.minimum(1, np.maximum(0, (t1 - t) / 0.08))
        parts["vocals"][i0:i1] += 0.25 * formant_voice(t, f0) * env

    out = {name: np.stack([sig, sig], axis=1).astype(np.float32) for name, sig in parts.items()}
    downbeats = beats[first::4]
    return FakeSong(beats=beats, downbeats=downbeats, first=first, parts=out, root=root, mode=mode)


def chords_signal(root: int, mode: str, seconds: float = 12.0, bpm: float = 124.0) -> np.ndarray:
    """Mono sustained chords of the key's progression with a bass, for key tests."""
    progression = MINOR_PROGRESSION if mode == "minor" else MAJOR_PROGRESSION
    n = int(seconds * SR)
    out = np.zeros(n)
    bar = 240.0 / bpm
    i = 0
    t = 0.0
    while t < seconds:
        degree, quality = progression[i % len(progression)]
        chord_root = (root + degree) % 12
        notes = chord_notes(chord_root, quality, 4) + [12 * 2 + chord_root + (12 if chord_root < 4 else 0)]
        for note in notes:
            _add(out, t, lambda x, f=midi_hz(note): 0.1 * _tone(x, f, 6, 2 * bar, 0.5), 2 * bar)
        t += 2 * bar
        i += 1
    return out.astype(np.float32)
