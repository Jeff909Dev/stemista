"""One job, start to end: download -> separate -> analyze -> a Song (docs/design.md, "Data flow")."""
from __future__ import annotations

import logging
import shutil
import time
from pathlib import Path
from typing import Callable

import numpy as np

from . import audio, key as keylib, onsets
from .analysis import AnalysisState
from .errors import Canceled, EngineError
from .files import free_folder, new_id, now
from .models import Job, LAYOUTS, Song, StemFile
from .paths import Paths
from .providers import Control, Provider
from .settings import SettingsStore
from .songs import SongStore

log = logging.getLogger("stemista.pipeline")
ALIGN_WINDOW_S = 20.0  # the stems' sum is checked against the source over this much audio
MAX_LAG = 2048  # samples searched each way


def lag(source: np.ndarray, total: np.ndarray, sr: int) -> int:
    """Samples by which `total` (the stems' sum) lags `source`, from their cross-correlation over the loudest
    ALIGN_WINDOW_S; 0 when they are aligned."""
    a, b = audio.mono(source).astype(np.float64), audio.mono(total).astype(np.float64)
    n = min(len(a), len(b))
    span = min(n, int(ALIGN_WINDOW_S * sr))
    if span < 4 * MAX_LAG:
        return 0
    hop = max(1, span // 2)
    starts = range(0, max(1, n - span + 1), hop)
    start = max(starts, key=lambda s: float(np.sum(a[s:s + span] ** 2)))
    x, y = a[start:start + span], b[start:start + span]
    size = 1 << int(np.ceil(np.log2(2 * span)))
    xc = np.fft.irfft(np.fft.rfft(y, size) * np.conj(np.fft.rfft(x, size)), size)
    lags = np.concatenate([xc[:MAX_LAG + 1], xc[-MAX_LAG:]])
    best = int(np.argmax(lags))
    return best if best <= MAX_LAG else best - len(lags)


SPLIT_BLOCK_S = 30.0  # the residual is split block by block, so a long song never needs gigabytes of spectrogram
RESIDUAL_GUARD_DB = 1.0  # a split that would raise OTHER's energy where the vocals dominate by more is not applied


def split_residual(residual: np.ndarray, vocals: np.ndarray, accompaniment: np.ndarray, other: np.ndarray,
                   sr: int) -> tuple[np.ndarray, np.ndarray, float]:
    """(the residual's part for VOCALS, its part for OTHER, how much OTHER's energy would rise where the vocals
    dominate, dB), the parts (frames, channels) summing to `residual` exactly: the time-frequency bins where the vocals
    outweigh the rest go to VOCALS, every other bin to OTHER. eval/residual_eval.py: added whole, the residual would
    raise OTHER's vocal bleed by up to 2.1 dB (fast) and 8.2 dB (best); split, by a median 0.28 dB (fast)."""
    from scipy.signal import ShortTimeFFT
    from scipy.signal.windows import hann
    stft = ShortTimeFFT(hann(4096, sym=False), 1024, sr, mfft=4096)  # finer than 2048 (OTHER +0.84 dB, not +1.12)
    to_vocals = np.zeros_like(residual, dtype=np.float32)
    block = int(SPLIT_BLOCK_S * sr)
    before = after = 0.0
    for a in range(0, len(residual), block):
        b = min(len(residual), a + block)
        n = b - a
        mask = np.abs(stft.stft(vocals[a:b].mean(axis=1).astype(np.float32))) > \
            np.abs(stft.stft(accompaniment[a:b].mean(axis=1).astype(np.float32)))
        for c in range(residual.shape[1]):
            spec = stft.stft(residual[a:b, c].astype(np.float32))
            to_vocals[a:b, c] = stft.istft(spec * mask, k1=n)[:n]
        o = other[a:b].mean(axis=1).astype(np.float32)
        gained = o + (residual[a:b] - to_vocals[a:b]).mean(axis=1)
        before += float((np.abs(stft.stft(o)) ** 2)[mask].sum())
        after += float((np.abs(stft.stft(gained)) ** 2)[mask].sum())
    rise = float(10 * np.log10((after + 1e-20) / (before + 1e-20)))
    return to_vocals, (residual - to_vocals).astype(np.float32), rise


def fit_stems(source: Path, stems: dict[str, Path], residual: bool = False) -> int:
    """Every stem made as long as source.wav and moved back by its lag, so their sum lines up with the source sample
    for sample; with `residual`, what the separator left out (source - sum of the stems) is shared out between
    VOCALS and OTHER (split_residual), so the stems sum to the source exactly. Returns the lag found (0 when the
    separator kept the alignment)."""
    src, sr = audio.read(source)
    datas = {}
    for stem, path in stems.items():
        data, rate = audio.read(path)
        if rate != sr:
            import soxr
            data = soxr.resample(data, rate, sr, quality="VHQ").astype(np.float32)
        if data.shape[1] == 1:
            data = np.repeat(data, 2, axis=1)
        datas[stem] = data
    total = audio.fit_length(np.sum([audio.fit_length(d, len(src)) for d in datas.values()], axis=0), len(src))
    shift = lag(src, total, sr)
    fitted = {}
    left = None
    for stem, data in datas.items():
        if shift > 0:
            data = data[shift:]
        elif shift < 0:
            data = np.concatenate([np.zeros((-shift, data.shape[1]), np.float32), data])
        fitted[stem] = audio.fit_length(data, len(src))
    if residual and "vocals" in fitted and "other" in fitted:
        left = (src - np.sum(list(fitted.values()), axis=0)).astype(np.float32)
        if float(np.abs(left).max()) < 1e-6:  # already exact (the fake provider's parts)
            residual = False
    if residual and "vocals" in fitted and "other" in fitted:
        rest = np.sum([d for s, d in fitted.items() if s != "vocals"], axis=0)
        to_vocals, to_other, rise = split_residual(left, fitted["vocals"], rest, fitted["other"], sr)
        if rise <= RESIDUAL_GUARD_DB:
            fitted["vocals"] = (fitted["vocals"] + to_vocals).astype(np.float32)
            fitted["other"] = (fitted["other"] + to_other).astype(np.float32)
        else:
            log.warning("the separator's residual would raise OTHER's vocal bleed by %.1f dB; left out", rise)
    for stem, data in fitted.items():
        audio.write(stems[stem], data, sr)
    if shift:
        log.warning("separator output lagged the source by %d samples; corrected", shift)
    return shift


def beat_levels(source: Path, beats) -> list[float]:
    """The mix's RMS level (dB) from each beat to the next (the last beat: half a second)."""
    data, sr = audio.read(source)
    m = audio.mono(data).astype(np.float64)
    c = np.concatenate([[0.0], np.cumsum(m * m)])
    b = np.sort(np.asarray(beats, dtype=np.float64))
    ends = np.append(b[1:], b[-1] + 0.5) if len(b) else b
    out = []
    for t0, t1 in zip(b, ends):
        i0, i1 = int(np.clip(t0 * sr, 0, len(m))), int(np.clip(t1 * sr, 0, len(m)))
        energy = (c[i1] - c[i0]) / max(1, i1 - i0)
        out.append(round(float(10 * np.log10(energy + 1e-12)), 2))
    return out


def analyze(source: Path, stems: dict[str, Path], tracked, duration: float, ctl: Control) -> AnalysisState:
    """Drum onsets (for the snap), the key of the harmonic stems, and the tracker's beats as an AnalysisState."""
    times, strengths = np.zeros(0), np.zeros(0)
    if "drums" in stems:
        drums, sr = audio.read(stems["drums"])
        times, strengths = onsets.detect(drums, sr)
    ctl.progress(0.3)
    levels = beat_levels(source, tracked.beats) if not tracked.exact else []
    loaded = {s: audio.read(p)[0] for s, p in stems.items() if s != "drums"}
    result = keylib.analyze(loaded, audio.SAMPLE_RATE, mix=audio.read(source)[0])
    ctl.progress(0.9)
    return AnalysisState(beats=[float(b) for b in tracked.beats], downbeats=[float(d) for d in tracked.downbeats],
                         exact=tracked.exact, duration=duration, key=result,
                         onsets=[float(t) for t in times], strengths=[float(s) for s in strengths], levels=levels)


class Pipeline:
    def __init__(self, paths: Paths, settings: SettingsStore, songs: SongStore, provider: Provider):
        self.paths, self.settings, self.songs, self.provider = paths, settings, songs, provider

    def run(self, job: Job, state: Callable[[str], None], ctl: Control) -> str:
        """The song id. `state` moves the job to downloading, separating, analyzing."""
        work = self.paths.work / job.id
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)
        folder: Path | None = None
        try:
            state("downloading")
            got = self.provider.download(job.url, work, ctl)
            ctl.title(got.title)
            ctl.check()
            parent = self.paths.expand(self.settings.get().stems_folder)
            folder = free_folder(parent, got.title)
            folder.mkdir(parents=True)
            source = folder / "source.wav"
            shutil.move(str(got.wav), source)
            frames, sr, _ = audio.info(source)

            state("separating")
            t0 = time.monotonic()
            stems = self.provider.separate(source, work, folder / "stems", job.layout, job.quality, ctl)
            missing = [s for s in LAYOUTS[job.layout] if s not in stems]
            if missing:
                raise EngineError(f"The separation gave no {', '.join(missing)} stem", "Retry the job.", 500)
            ctl.check()
            fit_stems(source, stems, residual=True)
            split_sec = round(time.monotonic() - t0, 1)

            state("analyzing")
            tracked = self.provider.beats(source, work, ctl.part(0, 0.4))
            ctl.check()
            analysis_state = analyze(source, stems, tracked, frames / sr, ctl.part(0.4, 1.0))
            ctl.check()
            song = Song(id=new_id(), title=got.title, url=job.url, duration_sec=round(frames / sr, 3), sample_rate=sr,
                        layout=job.layout, quality=job.quality, folder=str(folder), source=str(source),
                        stems=[StemFile(stem=s, file=str(stems[s])) for s in LAYOUTS[job.layout]],
                        analysis=analysis_state.analysis(), split_sec=split_sec, created_at=now())
            song = self.songs.add(song, analysis_state)
            ctl.progress(1.0)
            return song.id
        except (Canceled, EngineError, Exception):
            if folder is not None:
                shutil.rmtree(folder, ignore_errors=True)
            raise
        finally:
            shutil.rmtree(work, ignore_errors=True)
