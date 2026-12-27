"""The real provider: yt-dlp for the audio, audio-separator for the stems, Beat This! for the beats. Separation and
tracking run in a child process (stemista_engine.worker); models download on first use into
Application Support/Stemista/models (STEMISTA_MODELS elsewhere)."""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from .. import audio
from ..errors import Canceled, EngineError
from ..links import Link
from ..models import ModelsHealth
from ..paths import default_paths, log_hint
from ..procs import no_window, runnable
from ..worker import DEMUCS, ROFORMER
from .base import Control, Downloaded, Tracked

log = logging.getLogger("stemista.real")

# Files audio-separator downloads for each model (Separator.list_supported_model_files(), audio-separator 0.49).
MODEL_FILES = {
    "htdemucs.yaml": ["955717e8-8726e21a.th", "htdemucs.yaml"],
    "htdemucs_6s.yaml": ["5c90dfd2-34c22ccb.th", "htdemucs_6s.yaml"],
    ROFORMER: [ROFORMER, ROFORMER.replace(".ckpt", ".yaml")],
}
BEAT_CHECKPOINT = "beat_this-final0.ckpt"
# What torch and the NVIDIA libraries say when the GPU itself fails (out of memory on a small card, a card the CUDA
# build has no kernels for, a cuBLAS or cuDNN error, a driver too old): a step that ran on CUDA and failed so runs
# again on the CPU, slower, so the song still arrives. Words, not paths: a traceback through torch\cuda\ or
# site-packages\nvidia\ under any other error does not count.
GPU_FAILURE = re.compile(r"cuda out of memory|cuda error|cublas_status|cudnn error|cudnn_status|cufft_|"
                         r"no kernel image|nvidia driver|cuda driver|driver version is insufficient", re.IGNORECASE)


def gpu_failure(device: str | None, text: str) -> bool:
    """A worker's failure is the GPU's: it ran on CUDA and its error says the GPU failed."""
    return device == "cuda" and bool(GPU_FAILURE.search(text))


class WorkerFailed(EngineError):
    """A worker step that failed: `device`, where it said it ran (None before torch loaded), and `said`, its own
    error line, else the tail of its stderr."""

    def __init__(self, message: str, fix: str, device: str | None, said: str):
        super().__init__(message, fix, 500)
        self.device, self.said = device, said


def _yt_error(message: str, kind: str = "video") -> EngineError:
    """yt-dlp's error text as a clear message and fix, for a video or a playlist (Link.kind)."""
    low = message.lower()
    if kind == "playlist":
        if "unviewable" in low:
            return EngineError("YouTube makes this mix for each listener, so it has no list to read",
                               "Paste the songs' own links, or a playlist.", 422)
        # YouTube answers 400 or 404 to an id that is no playlist, and "does not exist" to a private one too.
        if "does not exist" in low or "http error 400" in low or "http error 404" in low or "private" in low:
            return EngineError("This playlist is private or does not exist",
                               "Check the link, or make the playlist public or unlisted.", 422)
    if "private video" in low:
        return EngineError("This video is private", "Ask the owner to make it public or unlisted.", 422)
    if "confirm your age" in low or "age-restricted" in low or "age restricted" in low or "inappropriate" in low:
        return EngineError("This video is age-restricted and YouTube asks to sign in",
                           "Pick another upload of the song.", 422)
    if "members-only" in low or "join this channel" in low:
        return EngineError("This video is for channel members only", "Pick another upload of the song.", 422)
    if "not available in your country" in low or "geo" in low and "restrict" in low:
        return EngineError("This video is not available in this country", "Pick another upload of the song.", 422)
    if "video unavailable" in low or "not available" in low or "has been removed" in low or "does not exist" in low:
        return EngineError("This video is unavailable", "Check the link; the video may have been removed.", 422)
    if "sign in to confirm you" in low and "bot" in low:
        return EngineError("YouTube asks to confirm this is not a bot", "Wait a few minutes and retry the job.", 503)
    if "unable to download" in low or "timed out" in low or "network" in low or "resolve" in low:
        return EngineError("The download failed: no connection to YouTube", "Check the internet connection and retry.",
                           503)
    return EngineError(f"The download failed: {message.strip()[:300]}", "Retry the job; update yt-dlp if it keeps failing.",
                       502)


def _bundled_deno() -> str | None:
    """The deno that yt-dlp's `deno` extra installed with the engine, for a Mac without Homebrew and for Windows."""
    try:
        from deno import find_deno_bin

        path = find_deno_bin()
        return path if path and runnable(path) else None
    except Exception:  # not installed, or its binary is missing
        return None


def _js_runtimes() -> dict:
    """yt-dlp solves YouTube's challenges with a JavaScript runtime: deno or node, on PATH or (on the Mac) wherever
    Homebrew put them, else the engine's own deno (_bundled_deno)."""
    runtimes = {}
    brew = [] if sys.platform == "win32" else audio.HOMEBREW
    for name in ("deno", "node"):
        path = shutil.which(name) or next((p for p in (f"{folder}/{name}" for folder in brew) if runnable(p)), None)
        if not path and name == "deno":
            path = _bundled_deno()
        if path:
            runtimes[name] = {"path": path}
    return runtimes


def worker_env(support: Path | None = None) -> dict:
    """The separation worker's environment: the engine's, with ffmpeg findable by name (audio.tool_path). On Windows
    in UTF-8 mode, so its output and the files its libraries write do not depend on the PC's code page."""
    from ..paths import default_paths

    support = default_paths().support if support is None else support
    env = {**os.environ, "PATH": audio.tool_path(support), "PYTHONUNBUFFERED": "1", "PYTORCH_ENABLE_MPS_FALLBACK": "1"}
    if sys.platform == "win32":
        env["PYTHONUTF8"] = "1"
    return env


class RealProvider:
    name = "real"

    def __init__(self, models: Path | None = None):
        self._models = models

    @property
    def models_dir(self) -> Path:
        return self._models or default_paths().models

    # -- links ---------------------------------------------------------------------------------------------------

    def _ydl(self, extra: dict | None = None):
        import yt_dlp
        return yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "noprogress": True, "socket_timeout": 20,
                                 "retries": 3, "js_runtimes": _js_runtimes(), **(extra or {})})

    def expand(self, link: Link, limit: int) -> tuple[list[tuple[str, str | None]], int]:
        if link.kind == "video":
            return [(link.url, None)], 0
        import yt_dlp
        try:
            # One more than the limit: YouTube does not always say how many there are, and a channel has thousands.
            with self._ydl({"extract_flat": "in_playlist", "skip_download": True, "playlistend": limit + 1}) as ydl:
                info = ydl.extract_info(link.url, download=False)
                found = [e for e in info.get("entries") or [] if e and e.get("id")]
        except yt_dlp.utils.DownloadError as e:
            raise _yt_error(str(e), "playlist") from None
        if not found:
            raise EngineError("The playlist is empty or private", "Check the playlist link.", 422)
        left_out = max(info.get("playlist_count") or 0, len(found)) - limit if len(found) > limit else 0
        return [(Link("video", e["id"]).url, e.get("title")) for e in found[:limit]], left_out

    # -- download ------------------------------------------------------------------------------------------------

    def download(self, url: str, work: Path, ctl: Control) -> Downloaded:
        import yt_dlp

        def hook(d):
            if ctl.canceled:
                raise yt_dlp.utils.DownloadCancelled("canceled")
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                if total:
                    ctl.progress(0.85 * d.get("downloaded_bytes", 0) / total)

        opts = {"format": "bestaudio/best", "outtmpl": str(work / "download.%(ext)s"), "noplaylist": True,
                "progress_hooks": [hook], "overwrites": True}
        try:
            with self._ydl(opts) as ydl:
                info = ydl.extract_info(url, download=False)
                if info.get("is_live"):
                    raise EngineError("This video is a live stream", "Wait until the stream ends and is saved.", 422)
                ctl.title(info.get("title") or url)
                ydl.process_info(info)
        except yt_dlp.utils.DownloadCancelled:
            raise Canceled() from None
        except yt_dlp.utils.DownloadError as e:
            if ctl.canceled:
                raise Canceled() from None
            raise _yt_error(str(e)) from None
        files = [p for p in work.glob("download.*") if not p.name.endswith((".part", ".ytdl"))]
        if not files:
            raise EngineError("The download finished without a file", "Retry the job.", 502)
        wav = work / "source.wav"
        audio.decode(files[0], wav, cancel=lambda: ctl.canceled)
        ctl.progress(1.0)
        frames, sr, _ = audio.info(wav)
        return Downloaded(wav=wav, title=info.get("title") or url, duration=frames / sr)

    # -- the worker ----------------------------------------------------------------------------------------------

    def _worker_or_cpu(self, command: str, args: dict, ctl: Control) -> dict:
        """The worker's result; when it failed on the GPU (gpu_failure), the worker's again with CUDA hidden."""
        try:
            return self._worker(command, args, ctl)
        except WorkerFailed as e:
            if ctl.canceled or not gpu_failure(e.device, e.said):
                raise
            log.warning("%s failed on the GPU, running it on the CPU: %s", command, e.message)
            return self._worker(command, args, ctl, extra_env={"CUDA_VISIBLE_DEVICES": ""})

    def _worker(self, command: str, args: dict, ctl: Control, timeout: float = 3600,
                extra_env: dict | None = None) -> dict:
        cmd = [sys.executable, "-m", "stemista_engine.worker", command, json.dumps(args)]
        env = {**worker_env(), **(extra_env or {})}
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                                errors="replace", env=env, stdin=subprocess.DEVNULL, **no_window())
        stderr: list[str] = []
        drain = threading.Thread(target=lambda: stderr.extend(proc.stderr), daemon=True)
        drain.start()
        killer_stop = threading.Event()

        def killer():
            while not killer_stop.wait(0.2):
                if ctl.canceled and proc.poll() is None:
                    proc.kill()
                    return

        threading.Thread(target=killer, daemon=True).start()
        result, error, ran_on = None, None, None
        try:
            for line in proc.stdout:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue  # a library printing to stdout
                if not isinstance(message, dict):
                    continue
                if "progress" in message:
                    try:
                        ctl.progress(float(message["progress"]))
                    except Canceled:
                        proc.kill()
                        raise
                elif "detail" in message:
                    ctl.detail(message["detail"])
                elif "device" in message:
                    ran_on = message["device"]
                elif "result" in message:
                    result = message["result"]
                elif "error" in message:
                    error = message["error"]
            proc.wait(timeout=timeout)
        finally:
            killer_stop.set()
            if proc.poll() is None:
                proc.kill()
        drain.join(2)
        if ctl.canceled:
            raise Canceled()
        if result is None:
            tail = "".join(stderr[-20:]).strip()
            log.warning("worker %s failed: %s\n%s", command, error, tail)
            raise WorkerFailed(f"The {command} step failed: {error or tail[-300:] or proc.returncode}",
                               f"Retry the job; see {log_hint()}.", ran_on, error or tail)
        return result

    def separate(self, source: Path, work: Path, out: Path, layout: int, quality: str, ctl: Control) -> dict[str, Path]:
        result = self._worker_or_cpu("separate", {"source": str(source), "out": str(out), "layout": layout,
                                                  "quality": quality, "models": str(self.models_dir / "separator")},
                                     ctl)
        return {stem: Path(path) for stem, path in result["stems"].items()}

    def beats(self, source: Path, work: Path, ctl: Control) -> Tracked:
        result = self._worker_or_cpu("beats", {"source": str(source),
                                               "checkpoint": str(self.models_dir / BEAT_CHECKPOINT)}, ctl)
        return Tracked(beats=result["beats"], downbeats=result["downbeats"], exact=False)

    # -- health --------------------------------------------------------------------------------------------------

    def models(self, layout: int, quality: str) -> ModelsHealth:
        needed = [ROFORMER] if quality == "best" else [DEMUCS[(quality, layout)]]
        sep = self.models_dir / "separator"
        missing = [m for m in needed if not all((sep / f).exists() for f in MODEL_FILES[m])]
        if not (self.models_dir / BEAT_CHECKPOINT).exists():
            missing.append(BEAT_CHECKPOINT)
        return ModelsHealth(ready=not missing, missing=missing)
