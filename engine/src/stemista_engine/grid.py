"""The beat grid from a tracker's beats and downbeats (docs/design.md, "Analysis" and "Tempo lock").

Song beat k is the k-th beat after the first downbeat (k = 0 on it, negative in the pickup). `Grid.time(k)` is
where it sounds in source.wav: a tracked beat where there is one, else extrapolated at the first interval before
the first beat and at the last interval after the last one. Everything here is pure, so every rule is a test.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

BEATS_PER_BAR = 4
MATCH_S = 0.07  # a tracker downbeat this close to a beat falls on it
PICKUP_SLACK_S = 0.010  # at most this much audio at the very start may lie before the render's first bar
MAX_TEMPO_FIX = 2  # halve or double at most twice each way
LOCAL_BEATS = 8  # the local tempo line of a beat runs through this many beats each way
STRAY_S = 0.012  # a tracked beat further than this from its local line is a stray and moves onto it
SNAP_S = 0.015  # then a beat moves onto the strongest drum hit this close to it
OFFSET_S = 0.040  # the tracker's lag behind the drum hits is measured on the hits this close to a beat
OFFSET_SHARE = 0.25  # ... when at least this share of the beats has one
BEAT_HIT_DB = 10.0  # a hit the snap takes is at most this much quieter than the song's typical beat hit
QUIET_DB = 24.0  # tracked beats at the start or end this far under the song's median level are dropped
FREE_SIGMA_S = (0.002, 0.030)  # an unanchored beat may sit as far from the smooth tempo curve as the tracker's
#                               own jitter in its run, within these bounds
FREE_ANCHOR_S = 0.0005  # ... which holds the anchored beats around its run to this
FREE_CONTEXT = 6  # anchored beats each side of a run that the curve goes through
FREE_RATIO_STEP = 0.02  # the curve changes the stretch ratio by at most this much from one beat to the next
LOCKED_BEATS = 32  # with this many anchored beats, the song's tempo, drift and confidence come from them alone
LOCKED_BARS = 4  # ... and the drift from its locked bars when there are this many
FREE_MIN_BARS = 2  # a free section is at least this long


@dataclass(frozen=True)
class Fixes:
    tempo: int = 0  # +1 per double, -1 per halve
    downbeat: int = 0  # beats the bar lines move, -1 per downbeatEarlier

    def apply(self, op: str) -> "Fixes":
        if op == "halve":
            return Fixes(max(-MAX_TEMPO_FIX, self.tempo - 1), self.downbeat)
        if op == "double":
            return Fixes(min(MAX_TEMPO_FIX, self.tempo + 1), self.downbeat)
        if op == "downbeatEarlier":
            return Fixes(self.tempo, (self.downbeat - 1) % BEATS_PER_BAR)
        if op == "downbeatLater":
            return Fixes(self.tempo, (self.downbeat + 1) % BEATS_PER_BAR)
        raise ValueError(op)


def clean(beats: np.ndarray) -> np.ndarray:
    """A tracker's beats without doubled beats (closer than 0.4 of the local interval) and with missed ones filled
    in evenly (an interval of n local intervals becomes n), so beat k is always the k-th beat of the music."""
    beats = np.unique(np.asarray(beats, dtype=np.float64))
    if len(beats) < 3:
        return beats

    def local(intervals: np.ndarray, i: int) -> float:
        return float(np.median(intervals[max(0, i - 8):i + 9]))

    intervals = np.diff(beats)
    keep = [beats[0]]
    for i in range(1, len(beats)):
        if beats[i] - keep[-1] < 0.4 * local(intervals, i - 1):
            continue
        keep.append(beats[i])
    beats = np.array(keep)
    if len(beats) < 3:
        return beats
    intervals = np.diff(beats)
    out = [beats[0]]
    for i, d in enumerate(intervals):
        n = max(1, int(round(d / local(intervals, i))))
        for j in range(1, n):
            out.append(beats[i] + d * j / n)
        out.append(beats[i + 1])
    return np.array(out)


def retempo(beats: np.ndarray, downbeats: np.ndarray, tempo: int) -> np.ndarray:
    """The beats at 2**tempo times the tracked tempo: every other beat per halve (the half that holds the most
    tracked downbeats), the midpoints added per double."""
    for _ in range(max(0, -tempo)):
        halves = [beats[r::2] for r in range(2)]
        on = [int(matches(h, downbeats).sum()) for h in halves]
        beats = halves[1] if on[1] > on[0] else halves[0]
    for _ in range(max(0, tempo)):
        if len(beats) < 2:
            break
        mids = (beats[:-1] + beats[1:]) / 2
        beats = np.sort(np.concatenate([beats, mids]))
    return beats


def matches(beats: np.ndarray, downbeats: np.ndarray) -> np.ndarray:
    """How many tracked downbeats fall on beats of each index mod 4."""
    counts = np.zeros(BEATS_PER_BAR, dtype=np.int64)
    if len(beats) == 0:
        return counts
    for d in downbeats:
        j = int(np.argmin(np.abs(beats - d)))
        if abs(beats[j] - d) <= MATCH_S:
            counts[j % BEATS_PER_BAR] += 1
    return counts


def _robust_line(j: np.ndarray, t: np.ndarray, at: float) -> float:
    """Where a line through (j, t) by least squares with Tukey's biweight (three passes) is at `at`."""
    w = np.ones(len(j))
    value = float(np.mean(t))
    for _ in range(3):
        sw = np.sqrt(w)
        A = np.stack([np.ones(len(j)), j - at], axis=1) * sw[:, None]
        coef, *_ = np.linalg.lstsq(A, t * sw, rcond=None)
        r = t - (coef[0] + coef[1] * (j - at))
        scale = max(1.4826 * float(np.median(np.abs(r))), 0.002)
        u = r / (4.685 * scale)
        w = np.where(np.abs(u) < 1, (1 - u * u) ** 2, 0.0) + 1e-6
        value = float(coef[0])
    return value


def regularize(beats: np.ndarray, half: int = LOCAL_BEATS, stray: float = STRAY_S) -> np.ndarray:
    """Every stray beat moved onto the robust line through its `half` neighbours each way. A beat is a stray when it
    lies further than `stray` seconds from that line and from the lines through only its neighbours before or only
    those after (so a real change of tempo, which one side agrees with, is kept). Beat This! places a beat 30-45 ms
    off now and then (a fill, a breakdown); the local lines keep the tempo the beats around it agree on, drift
    included."""
    b = np.asarray(beats, dtype=np.float64)
    n = len(b)
    if n < 5:
        return b.copy()
    out = b.copy()
    idx = np.arange(n, dtype=np.float64)
    for k in range(n):
        lo, hi = max(0, k - half), min(n, k + half + 1)
        around = [i for i in range(lo, hi) if i != k]
        centre = _robust_line(idx[around], b[around], k)
        if abs(b[k] - centre) <= stray:
            continue
        sides = [list(range(lo, k)), list(range(k + 1, hi))]
        if any(len(side) >= 5 and abs(b[k] - _robust_line(idx[side], b[side], k)) <= stray for side in sides):
            continue
        out[k] = centre
    return np.maximum.accumulate(out)


def tracker_offset(beats: np.ndarray, onsets: np.ndarray, window: float = OFFSET_S) -> float:
    """How far the drum hits sit from the tracker's beats, the median over the beats with a hit within `window`
    (0 when fewer than OFFSET_SHARE of them have one). Beat This! answers some 10-20 ms after a kick's attack (17 ms
    on the first real song); the render wants the attack on the grid line."""
    if len(onsets) == 0 or len(beats) == 0:
        return 0.0
    if len(onsets) < 2:
        return 0.0
    pos = np.clip(np.searchsorted(onsets, beats), 1, len(onsets) - 1)
    nearest = np.where(np.abs(onsets[pos - 1] - beats) <= np.abs(onsets[pos] - beats), onsets[pos - 1], onsets[pos])
    d = nearest - beats
    d = d[np.abs(d) <= window]
    if len(d) < OFFSET_SHARE * len(beats):
        return 0.0
    return float(np.median(d))


def snap_anchors(beats: np.ndarray, onsets: np.ndarray, strengths: np.ndarray,
                 window: float = SNAP_S) -> tuple[np.ndarray, np.ndarray]:
    """(the beats, which of them are anchored). A beat moves onto the earliest beat's hit within `window` seconds (a
    drum onset at most BEAT_HIT_DB under the song's typical beat hit: not a shaker) and is anchored there. A beat
    without one between two anchored beats at most 16 apart goes on the straight line between them and counts as
    anchored too (the drums around it fix it); any other stays where the tracker put it, unanchored."""
    beats = np.asarray(beats, dtype=np.float64).copy()
    anchored = np.zeros(len(beats), dtype=bool)
    if len(onsets) == 0 or len(beats) == 0:
        return beats, anchored
    from .onsets import beat_loudness
    floor = beat_loudness(onsets, strengths, beats, window) - BEAT_HIT_DB
    snapped = np.zeros(len(beats), dtype=bool)
    shift = np.zeros(len(beats))
    for i, b in enumerate(beats):
        lo, hi = np.searchsorted(onsets, [b - window, b + window])
        loud = [j for j in range(lo, hi) if strengths[j] >= floor]
        if loud:  # the earliest: a clap flammed 18 ms behind the kick is louder, but the kick is the beat
            shift[i] = onsets[loud[0]] - b
            snapped[i] = True
    idx = np.flatnonzero(snapped)
    if len(idx) == 0:
        return beats, anchored
    out = beats + np.where(snapped, shift, 0.0)
    anchored |= snapped
    for i in np.flatnonzero(~snapped):
        pos = np.searchsorted(idx, i)
        left = idx[pos - 1] if pos > 0 else None
        right = idx[pos] if pos < len(idx) else None
        if left is not None and right is not None and right - left <= 16:
            w = (i - left) / (right - left)  # on the straight line between the snapped beats around it
            out[i] = (1 - w) * out[left] + w * out[right]
            anchored[i] = True
        # else it stays where its line put it: a single neighbour's own snap (a hit a few ms off) is no trend
    return np.maximum.accumulate(out), anchored


def snap(beats: np.ndarray, onsets: np.ndarray, strengths: np.ndarray, window: float = SNAP_S) -> np.ndarray:
    """The beats of snap_anchors."""
    return snap_anchors(beats, onsets, strengths, window)[0]


def ratio_steps(beats: np.ndarray) -> np.ndarray:
    """How much the stretch ratio changes from one beat to the next: |interval / next interval - 1|."""
    d = np.diff(np.asarray(beats, dtype=np.float64))
    return np.abs(d[:-1] / d[1:] - 1.0) if len(d) > 1 else np.zeros(0)


def jitter(beats: np.ndarray) -> float:
    """The tracker's jitter in a run of beats: the spread of their second differences (white noise of spread s on
    the beat times gives second differences of spread s * sqrt(6); a tempo drift adds next to nothing)."""
    d2 = np.diff(np.asarray(beats, dtype=np.float64), 2)
    if len(d2) < 3:
        return FREE_SIGMA_S[1]
    return float(1.4826 * np.median(np.abs(d2 - np.median(d2))) / np.sqrt(6))


def smooth_free(beats: np.ndarray, anchored: np.ndarray, limit: float = FREE_RATIO_STEP) -> np.ndarray:
    """The unanchored beats moved onto a smooth tempo curve: per run of them, a smoothing spline of beat time over beat
    index through the run and the anchored beats around it (those held to half a millisecond, the run's to the
    tracker's own jitter there), smoothed more until no beat changes the stretch ratio of the next by more than
    `limit`. A tracker's
    jitter in a drumless intro (Beat This! on the first real song: +-5 % from beat to beat) would otherwise reach
    the render as a ratio swinging every half second, a warble on a held vocal."""
    from scipy.interpolate import UnivariateSpline
    b = np.asarray(beats, dtype=np.float64).copy()
    n = len(b)
    if n < 6 or anchored.all():
        return b
    free = ~anchored
    edges = np.flatnonzero(np.diff(np.concatenate([[0], free.astype(np.int8), [0]])))
    for i0, i1 in zip(edges[::2], edges[1::2]):  # the run is b[i0:i1]
        lo, hi = max(0, i0 - FREE_CONTEXT), min(n, i1 + FREE_CONTEXT)
        x = np.arange(lo, hi, dtype=np.float64)
        y = b[lo:hi]
        if len(x) < 5:
            continue
        held = anchored[lo:hi]
        s = float(np.clip(jitter(b[i0:i1]), *FREE_SIGMA_S))
        for _ in range(8):
            w = np.where(held, 1.0 / FREE_ANCHOR_S, 1.0 / s)
            fit = UnivariateSpline(x, y, w=w, k=3, s=len(x))(x)
            run = np.where(held, y, fit)
            steps = ratio_steps(run)  # step j spans beats j, j+1, j+2: only those that move a free beat count
            moved = ~(held[:-2] & held[1:-1] & held[2:])
            if steps[moved].max(initial=0.0) <= limit:
                break
            s *= 1.6
        b[lo:hi] = np.where(held, y, run)
    return np.maximum.accumulate(b)


@dataclass(frozen=True)
class Grid:
    beats: np.ndarray  # seconds in source.wav, every beat (pickup included), after fixes
    first: int  # index in `beats` of the first downbeat
    duration: float
    confidence: float
    anchored: np.ndarray | None = None  # per beat: held by a drum hit (else on the smooth tempo curve)

    # -- the beat <-> time map ----------------------------------------------------------------------------------

    def time(self, k: float) -> float:
        """Seconds in source.wav of song beat k (fractional k interpolates linearly)."""
        b = self.beats
        if len(b) == 1:
            return float(b[0] + k * 0.5)
        i = self.first + k
        if i <= 0:
            return float(b[0] + i * (b[1] - b[0]))
        if i >= len(b) - 1:
            return float(b[-1] + (i - (len(b) - 1)) * (b[-1] - b[-2]))
        lo = int(math.floor(i))
        return float(b[lo] + (i - lo) * (b[lo + 1] - b[lo]))

    def beat_at(self, t: float) -> float:
        """The song beat sounding at `t` seconds: the inverse of time()."""
        b = self.beats
        if len(b) == 1:
            return (t - b[0]) / 0.5
        if t <= b[0]:
            return (t - b[0]) / (b[1] - b[0]) - self.first
        if t >= b[-1]:
            return (len(b) - 1) + (t - b[-1]) / (b[-1] - b[-2]) - self.first
        lo = int(np.searchsorted(b, t, side="right")) - 1
        return lo + (t - b[lo]) / (b[lo + 1] - b[lo]) - self.first

    # -- the readouts -------------------------------------------------------------------------------------------

    @property
    def first_downbeat(self) -> float:
        return float(self.beats[self.first])

    @property
    def bpm(self) -> float:
        """Least-squares fit of beat time against beat index, as BPM to 0.01: over the anchored beats when there are
        LOCKED_BEATS of them (a free intro at another tempo does not pull the song's tempo), else over every beat."""
        if len(self.beats) < 2:
            return 120.0
        idx = np.arange(len(self.beats), dtype=np.float64)
        use = self.anchored if self.anchored is not None and self.anchored.sum() >= LOCKED_BEATS else None
        x, y = (idx[use], self.beats[use]) if use is not None else (idx, self.beats)
        slope = np.polyfit(x, y, 1)[0]
        return round(60.0 / slope, 2)

    @property
    def pre_bars(self) -> int:
        """Whole bars before the first downbeat that hold the pickup: song beat -4 * preBars is at or before the
        file's start (PICKUP_SLACK_S of leading audio may fall before it)."""
        p = 0
        while self.time(-BEATS_PER_BAR * p) > PICKUP_SLACK_S and p < 64:
            p += 1
        return p

    @property
    def bars(self) -> int:
        """Bars from the first downbeat to the end of the file."""
        return max(1, math.ceil(self.beat_at(self.duration) / BEATS_PER_BAR - 1e-6))

    @property
    def last_beat(self) -> int:
        """The last song beat that is a tracked beat."""
        return len(self.beats) - 1 - self.first

    def bar_bpm(self, bar: int) -> float:
        """The tempo of bar `bar` (0 = the first downbeat's)."""
        k = bar * BEATS_PER_BAR
        return 60.0 * BEATS_PER_BAR / (self.time(k + BEATS_PER_BAR) - self.time(k))

    def tempo_curve(self) -> list[tuple[int, float]]:
        """(bar number from 1, bpm) per bar."""
        return [(b + 1, round(self.bar_bpm(b), 2)) for b in range(self.bars)]

    def tracked_bars(self) -> range:
        """Bars whose five beats (four and the next downbeat) are all tracked beats."""
        return range(0, max(0, (self.last_beat - BEATS_PER_BAR) // BEATS_PER_BAR + 1))

    def locked_bars(self) -> list[int]:
        """Tracked bars whose five beats are all anchored on the drums (every tracked bar of a ground-truth grid)."""
        bars = list(self.tracked_bars())
        if self.anchored is None:
            return bars
        return [b for b in bars if self.anchored[self.first + b * BEATS_PER_BAR:
                                                 self.first + b * BEATS_PER_BAR + BEATS_PER_BAR + 1].all()]

    def free_bars(self) -> list[tuple[int, int]]:
        """Runs of bars (from 1, inclusive) where fewer than half the beats are anchored: the grid there follows the
        music's own smoothed tempo, not the drums (a drumless intro, a fade-out). Runs of FREE_MIN_BARS or more."""
        if self.anchored is None:
            return []
        free = []
        for b in range(self.bars):
            k = self.first + b * BEATS_PER_BAR
            beats = self.anchored[max(0, k):min(len(self.anchored), k + BEATS_PER_BAR)]
            free.append(len(beats) == 0 or beats.mean() < 0.5)
        runs, start = [], None
        for b, f in enumerate(free + [False]):
            if f and start is None:
                start = b
            elif not f and start is not None:
                if b - start >= FREE_MIN_BARS:
                    runs.append((start + 1, b))
                start = None
        return runs

    @property
    def drift(self) -> float:
        """The largest |bar bpm - bpm| over the locked bars (when there are LOCKED_BARS of them; else over every
        tracked bar): how far the drums drift, not how different a free intro is."""
        bars = self.locked_bars()
        if len(bars) < LOCKED_BARS:
            bars = list(self.tracked_bars())
        if len(bars) == 0:
            return 0.0
        return round(max(abs(self.bar_bpm(b) - self.bpm) for b in bars), 2)

    def downbeats(self) -> list[float]:
        return [float(t) for t in self.beats[self.first::BEATS_PER_BAR]]

    def unlocked_ms(self, bar: int) -> list[float]:
        """Beats of `bar` against a constant grid at the average tempo from the first locked bar's downbeat (the
        first downbeat of a song without a free start), in ms: what warping the whole song at one tempo from there
        would leave."""
        period = 60.0 / self.bpm
        locked = self.locked_bars()
        k0 = locked[0] * BEATS_PER_BAR if locked and self.free_bars() else 0
        out = []
        for j in range(BEATS_PER_BAR):
            k = bar * BEATS_PER_BAR + j
            out.append((self.time(k) - (self.time(k0) + (k - k0) * period)) * 1000.0)
        return out


def trim_quiet(beats: np.ndarray, levels, quiet: float = QUIET_DB) -> np.ndarray:
    """The beats without those at the start and at the end that sound QUIET_DB or more under the song's median
    level (a fade-in or fade-out, where a tracker wanders); the grid extrapolates over them."""
    if levels is None or len(levels) != len(beats) or len(beats) < 8:
        return beats
    lv = np.asarray(levels, dtype=np.float64)
    loud = np.flatnonzero(lv > np.median(lv) - quiet)
    if len(loud) < 4:
        return beats
    return beats[loud[0]:loud[-1] + 1]


def build(beats, downbeats, duration: float, fixes: Fixes = Fixes(), onsets=None, strengths=None,
          tracked: bool = False, levels=None) -> Grid:
    """The grid of a tracker's output after cleaning and the fixes. `tracked` (a beat tracker's estimate, not ground
    truth): the beats of quiet edges go (`levels`: each beat's level, dB), stray beats move onto their local tempo
    line. With drum onsets, every beat then moves by the tracker's
    median lag behind the drum hits, and onto the strongest hit within SNAP_S."""
    downbeats = np.asarray(downbeats, dtype=np.float64)
    b = np.asarray(beats, dtype=np.float64)
    if tracked and levels is not None:
        order = np.argsort(b)
        b, levels = trim_quiet(b[order], np.asarray(levels, dtype=np.float64)[order]), None
    b = clean(b)
    if len(b) < 2:
        raise ValueError("fewer than two beats")
    b = retempo(b, downbeats, fixes.tempo)
    anchored = np.ones(len(b), dtype=bool)  # ground truth: every beat is where it is
    if tracked:
        b = regularize(b)
        anchored = np.zeros(len(b), dtype=bool)
    if onsets is not None and len(onsets):
        hits = np.asarray(onsets, dtype=np.float64)
        b = b + tracker_offset(b, hits)  # every beat, those without a hit too
        b, anchored = snap_anchors(b, hits, np.asarray(strengths, dtype=np.float64))
    if tracked:
        b = smooth_free(b, anchored)
    counts = matches(b, downbeats)
    phase = int(np.argmax(counts)) if counts.sum() else 0
    first = (phase + fixes.downbeat) % BEATS_PER_BAR
    if first >= len(b):
        first = 0
    # How regular the tracker's downbeats are where the drums hold the grid: a free intro's are a guess.
    held = downbeats
    if anchored.sum() >= LOCKED_BEATS and len(downbeats):
        nearest = np.clip(np.searchsorted(b, downbeats), 0, len(b) - 1)
        held = downbeats[anchored[nearest]]
        if len(held) < 8:
            held = downbeats
    on = matches(b, held)
    confidence = float(on[phase] / len(held)) if len(held) else 0.0
    return Grid(beats=b, first=first, duration=float(duration), confidence=round(min(1.0, confidence), 3),
                anchored=anchored)
