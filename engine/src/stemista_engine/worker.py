"""Separation and beat tracking in a child process, so torch never loads in the server, a cancel kills it at
once, and GPU memory (MPS on the Mac, CUDA on a Windows PC with an NVIDIA GPU) is freed after every job. The parent (providers/real.py) passes one JSON argument and reads
JSON lines from stdout: {"device": "cuda" | "mps" | "cpu"} once torch is loaded, {"progress": 0..1}, then
{"result": ...} or {"error": ..., "fix": ...}.

    python -m stemista_engine.worker separate '{"source", "out", "layout", "quality", "models"}'
    python -m stemista_engine.worker beats '{"source", "checkpoint"}'
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

SEPARATOR_SR = 44100  # the separation models' rate
# BEST: jarredou's BS-RoFormer SW, 6 stems in one pass. MVSEP Multisong SDR: vocals 11.30, drums 14.11, bass 14.62,
# other 8.72 (the BS-RoFormer viperx vocals model it replaces: 10.87; Gabox Mel-RoFormer FV4: 10.58). On an M5 Max
# in fp16 it separates 60 s in 14 s, 4.3x real time, against 23.8 s for the viperx vocals alone before Demucs.
ROFORMER = "BS-Roformer-SW.ckpt"
DEMUCS = {("fast", 4): "htdemucs.yaml", ("fast", 6): "htdemucs_6s.yaml"}
LANES = {4: ["vocals", "drums", "bass", "other"], 6: ["vocals", "drums", "bass", "piano", "guitar", "other"]}


def fold_layout(stems: dict, layout: int) -> dict:
    """The layout's stems in lane order; for 4 stems, guitar and piano go into OTHER, so the stems still sum to what
    the model heard."""
    stems = dict(stems)
    if layout == 4:
        for extra in ("guitar", "piano"):
            if extra in stems:
                stems["other"] = stems["other"] + stems.pop(extra)
    missing = [s for s in LANES[layout] if s not in stems]
    if missing:
        raise RuntimeError(f"the separator gave {sorted(stems)}, not {missing}")
    return {stem: stems[stem] for stem in LANES[layout]}
BEAT_THIS_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt"
BEAT_FPS = 50
# audio-separator scales any stem (and RoFormer's input) that peaks above its normalization_threshold (at most 1.0)
# down to it, which breaks "the stems sum to the source". The mix goes in this much quieter, and the stems come
# back this much louder, so nothing reaches the threshold. Demucs normalises its input itself; the RoFormer models
# are trained with gain augmentation.
HEADROOM = 0.5


def device(torch) -> str:
    """Where the models run: an NVIDIA GPU (CUDA), else Apple Silicon's GPU (MPS), else the CPU."""
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def say(**message) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


class Progress:
    """Maps the progress bars the models draw onto 0..1 of the whole call: stage i of n spans [i/n, (i+1)/n], and
    a stage expects `bars` bars (Demucs draws one per shift and per model of a bag)."""

    def __init__(self):
        self.stage, self.stages, self.bars, self.done, self.last = 0, 1, 1, 0, 0.0

    def begin(self, stage: int, stages: int, bars: int) -> None:
        self.stage, self.stages, self.bars, self.done = stage, stages, max(1, bars), 0

    def report(self, fraction: float) -> None:
        within = min(1.0, (self.done + max(0.0, min(1.0, fraction))) / self.bars)
        value = (self.stage + within) / self.stages
        if value >= self.last + 0.005 or value >= 1.0:
            self.last = max(self.last, value)
            say(progress=round(self.last, 4))

    def bar_done(self) -> None:
        self.done += 1


PROGRESS = Progress()


def model_download(got: int, total: int, shown: float) -> float:
    """Says "MODEL 577 / 913 MB" as the job's detail every 1 % of a model file (the first BEST job downloads 913 MB,
    the beat model 81 MB from a slow server) and returns the fraction last said."""
    fraction = min(1.0, got / total)
    if fraction >= shown + 0.01 or (fraction >= 1.0 and shown < 1.0):
        say(detail={"label": f"MODEL {got // 2**20} / {total // 2**20} MB", "progress": round(fraction, 3)})
        return fraction
    return shown


class _Bar:
    """Stands in for tqdm: iterates like it and reports into PROGRESS."""

    def __init__(self, iterable=None, total=None, unit=None, **_):
        self.iterable = iterable
        self.total = total if total is not None else (len(iterable) if hasattr(iterable, "__len__") else None)
        self.n = 0
        self.download = unit == "iB"  # a model file arriving: the job's detail, not the separation's progress
        self._shown = -1.0

    def __iter__(self):
        for item in self.iterable:
            yield item
            self.update(1)
        if not self.download:
            PROGRESS.bar_done()

    def update(self, n=1):
        self.n += n
        if self.download:
            self._report_download()
        elif self.total:
            PROGRESS.report(self.n / self.total)

    def _report_download(self) -> None:
        if self.total:
            self._shown = model_download(self.n, self.total, self._shown)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        if self.download and self._shown >= 0:
            self._shown = -1.0
            say(detail=None)

    def set_description(self, *a, **k):
        pass

    def set_postfix(self, *a, **k):
        pass

    def refresh(self, *a, **k):
        pass

    def __len__(self):
        return self.total or 0


def _quiet_tqdm() -> None:
    import tqdm
    tqdm.tqdm = _Bar
    try:
        import tqdm.auto
        tqdm.auto.tqdm = _Bar
    except ImportError:
        pass


class Separation:
    """The layout's stems of a mix, with the models loaded once and kept (the eval separates many tracks)."""

    def __init__(self, models: Path, layout: int, quality: str):
        _quiet_tqdm()
        self.models, self.layout, self.quality = Path(models), int(layout), quality
        self.models.mkdir(parents=True, exist_ok=True)
        self.shifts = 1
        self.demucs = DEMUCS.get((quality, self.layout))
        self._loaded: dict = {}

    def _separator(self, model: str):
        if model not in self._loaded:
            import logging

            import torch
            from audio_separator.separator import Separator
            # fp16 for the RoFormer on a GPU (on MPS 2.2x faster for the BS-RoFormer family at the same output to
            # 53.9 dB). Demucs stays in fp32.
            fast = model == ROFORMER and device(torch) != "cpu"
            separator = Separator(log_level=logging.WARNING, model_file_dir=str(self.models), output_dir=None,
                                  use_autocast=fast, sample_rate=SEPARATOR_SR, normalization_threshold=1.0,
                                  amplification_threshold=0.0,
                                  demucs_params={"segment_size": "Default", "shifts": self.shifts, "overlap": 0.25,
                                                 "segments_enabled": True})
            separator.load_model(model_filename=model)
            self._loaded[model] = separator
        return self._loaded[model]

    def _run(self, model: str, audio, stage: int, stages: int, bars: int) -> dict:
        import numpy as np
        PROGRESS.begin(stage, stages, bars)
        stems = self._separator(model).separate_numpy(audio, SEPARATOR_SR)
        for name, a in stems.items():
            if float(np.abs(a).max()) >= 0.999:
                print(f"warning: {model} {name} reached the normalization threshold", file=sys.stderr)
        return {name.lower(): np.asarray(a, dtype=np.float32) for name, a in stems.items()}

    def run(self, mix, sr: int) -> dict:
        """{stem: (frames, channels) float32 at `sr`} for a (frames, channels) mix at `sr`."""
        import numpy as np
        import soxr
        x44 = HEADROOM * soxr.resample(mix, sr, SEPARATOR_SR, quality="VHQ").astype(np.float32)
        if self.quality == "best":
            stems = self._run(ROFORMER, x44, 0, 1, 1)
        else:
            stems = self._run(self.demucs, x44, 0, 1, self.shifts)
        stems = fold_layout(stems, self.layout)
        return {stem: soxr.resample(data / HEADROOM, SEPARATOR_SR, sr, quality="VHQ").astype(np.float32)
                for stem, data in stems.items()}

    def close(self) -> None:
        self._loaded.clear()
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        if torch.backends.mps.is_available():
            torch.mps.empty_cache()


def separate(args: dict) -> dict:
    import soundfile as sf
    import torch

    say(device=device(torch))  # audio-separator picks the same one
    source, out = Path(args["source"]), Path(args["out"])
    out.mkdir(parents=True, exist_ok=True)
    mix, sr = sf.read(str(source), dtype="float32", always_2d=True)
    separation = Separation(Path(args["models"]), int(args["layout"]), args["quality"])
    stems = separation.run(mix, sr)
    separation.close()
    files = {}
    for stem, data in stems.items():
        path = out / f"{stem}.wav"
        sf.write(str(path), data, sr, subtype="FLOAT", format="WAV")
        files[stem] = str(path)
    return {"stems": files}


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "stemista-engine"})
    with urllib.request.urlopen(request, timeout=60) as response, open(part, "wb") as f:
        total = int(response.headers.get("Content-Length") or 0)
        got, shown = 0, -1.0
        while chunk := response.read(1 << 20):
            f.write(chunk)
            got += len(chunk)
            if total:
                shown = model_download(got, total, shown)
    from .files import replace
    replace(part, dest)
    say(detail=None)


def peaks(logits, threshold: float = 0.0):
    """Beat This!'s minimal peak picking (maxima within +-70 ms, logit > 0), each refined to a fraction of a frame
    by a parabola through its neighbours."""
    import numpy as np
    from scipy.ndimage import maximum_filter1d
    lg = np.asarray(logits, dtype=np.float64)
    is_peak = (lg == maximum_filter1d(lg, size=7, mode="constant", cval=-1e9)) & (lg > threshold)
    out = []
    for i in np.flatnonzero(is_peak):
        d = 0.0
        if 0 < i < len(lg) - 1:
            a, b, c = lg[i - 1], lg[i], lg[i + 1]
            den = a - 2 * b + c
            if den < 0:
                d = float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
        out.append((i + d) / BEAT_FPS)
    # adjacent equal maxima count once
    merged = []
    for t in out:
        if merged and t - merged[-1] < 1.5 / BEAT_FPS:
            continue
        merged.append(t)
    return merged


def beats(args: dict) -> dict:
    import numpy as np
    import soundfile as sf
    import torch
    from beat_this.inference import Audio2Frames

    checkpoint = Path(args["checkpoint"])
    if not checkpoint.exists():
        download(BEAT_THIS_URL, checkpoint)
    mix, sr = sf.read(str(args["source"]), dtype="float32", always_2d=True)
    signal = mix.mean(axis=1)
    where = "cpu" if os.environ.get("STEMISTA_BEATS_CPU") else device(torch)
    say(device=where)
    try:
        beat_logits, downbeat_logits = Audio2Frames(str(checkpoint), device=where)(signal, sr)
    except Exception:
        if where == "cpu":
            raise
        say(device="cpu")
        beat_logits, downbeat_logits = Audio2Frames(str(checkpoint), device="cpu")(signal, sr)
    say(progress=0.9)
    b = peaks(beat_logits.cpu().numpy())
    d = peaks(downbeat_logits.cpu().numpy())
    if b:  # every downbeat is a beat (as Beat This!'s own postprocessing does)
        arr = np.array(b)
        d = sorted({float(arr[int(np.argmin(np.abs(arr - t)))]) for t in d})
    return {"beats": b, "downbeats": d}


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] not in ("separate", "beats"):
        print("usage: python -m stemista_engine.worker separate|beats '<json>'", file=sys.stderr)
        return 2
    try:
        result = (separate if argv[0] == "separate" else beats)(json.loads(argv[1]))
    except Exception as e:  # reported to the parent as a line, with the traceback on stderr
        import traceback
        traceback.print_exc()
        say(error=f"{type(e).__name__}: {e}")
        return 1
    say(result=result)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
