"""WAV files, ffmpeg and waveform peaks."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

from .errors import EngineError
from .files import replace
from .procs import no_window, runnable

SAMPLE_RATE = 48000
FFMPEG_FIX = "Install ffmpeg with Homebrew: brew install ffmpeg."
FFMPEG_FIX_WINDOWS = "Install Stemista again: its installer sets up the engine with its own ffmpeg."
HOMEBREW = ["/opt/homebrew/bin", "/usr/local/bin"]  # where Homebrew puts programs on the Mac


def read(path: Path | str) -> tuple[np.ndarray, int]:
    """(frames, channels) float32 and the sample rate."""
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    return data, int(sr)


def write(path: Path | str, data: np.ndarray, sr: int) -> None:
    """32-bit float WAV, written beside the file and renamed into place."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part.wav")
    sf.write(str(tmp), np.ascontiguousarray(data, dtype=np.float32), sr, subtype="FLOAT", format="WAV")
    replace(tmp, path)


def info(path: Path | str) -> tuple[int, int, int]:
    """(frames, sample rate, channels)."""
    i = sf.info(str(path))
    return int(i.frames), int(i.samplerate), int(i.channels)


def mono(data: np.ndarray) -> np.ndarray:
    return data.mean(axis=1) if data.ndim == 2 else data


def fit_length(data: np.ndarray, frames: int) -> np.ndarray:
    """`data` cut or zero-padded at the end to `frames`."""
    if len(data) >= frames:
        return data[:frames]
    pad = np.zeros((frames - len(data),) + data.shape[1:], dtype=data.dtype)
    return np.concatenate([data, pad])


def bundled_ffmpeg() -> str | None:
    """The ffmpeg that imageio-ffmpeg installed with the engine: the only one on a Mac without Homebrew and on
    Windows."""
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:  # not installed, or its binary is missing
        return None


def ffmpeg(platform: str = sys.platform) -> str:
    """ffmpeg on PATH, else Homebrew's (on the Mac), else the engine's own (bundled_ffmpeg): the plugin may start
    the engine with a short PATH."""
    brew = [] if platform == "win32" else [f"{folder}/ffmpeg" for folder in HOMEBREW]
    candidates = (c() for c in [lambda: shutil.which("ffmpeg"), *[lambda b=b: b for b in brew], bundled_ffmpeg])
    for candidate in candidates:  # the engine's own last: imageio-ffmpeg checks it by running it
        if candidate and runnable(candidate, platform):
            return candidate
    raise EngineError("ffmpeg is not installed", FFMPEG_FIX_WINDOWS if platform == "win32" else FFMPEG_FIX, 503)


def ffmpeg_dir(support: Path, platform: str = sys.platform) -> Path:
    """A folder holding an executable named `ffmpeg` that is ffmpeg(): its own folder when it is named so, else
    <support>/bin with a link to it (the engine's own ffmpeg is named ffmpeg-macos-... or ffmpeg-win-...).
    audio-separator runs `ffmpeg` by name, so this folder has to be on PATH. On Windows the link is a hard link
    named ffmpeg.exe (a copy where the volume has none), since a symlink needs a privilege users lack."""
    exe = Path(ffmpeg(platform))
    if exe.name.lower() == ("ffmpeg.exe" if platform == "win32" else "ffmpeg"):
        return exe.parent
    folder = support / "bin"
    folder.mkdir(parents=True, exist_ok=True)
    if platform == "win32":
        _windows_link(exe, folder / "ffmpeg.exe")
        return folder
    link = folder / "ffmpeg"
    if not (link.is_symlink() and os.readlink(link) == str(exe)):
        tmp = folder / f".ffmpeg.{os.getpid()}"
        tmp.unlink(missing_ok=True)
        tmp.symlink_to(exe)
        os.replace(tmp, link)
    return folder


def _windows_link(exe: Path, link: Path) -> None:
    """`link` becomes `exe`: a hard link, else a copy (kept when its size and time match). A link in use by a
    running ffmpeg cannot be replaced; it stays, an ffmpeg all the same."""
    try:
        if os.path.samefile(link, exe):
            return
        a, b = link.stat(), exe.stat()
        if a.st_size == b.st_size and a.st_mtime_ns == b.st_mtime_ns:
            return
    except OSError:  # no link yet
        pass
    tmp = link.with_name(f".ffmpeg.{os.getpid()}.exe")
    tmp.unlink(missing_ok=True)
    try:
        os.link(exe, tmp)
    except OSError:
        shutil.copy2(exe, tmp)
    try:
        replace(tmp, link)
    except PermissionError:
        tmp.unlink(missing_ok=True)
        if not link.exists():
            raise


def tool_path(support: Path, base: str | None = None, platform: str = sys.platform) -> str:
    """PATH for the engine and every program it starts: ffmpeg's folder first, then Homebrew's (on the Mac), then
    `base` (os.environ's PATH by default). Live starts the plugin, and the plugin the engine, with
    PATH=/usr/bin:/bin:/usr/sbin:/sbin on the Mac, where `ffmpeg` by name is not found; on Windows no ffmpeg is on
    PATH at all."""
    base = os.environ.get("PATH", "") if base is None else base
    try:
        first = [str(ffmpeg_dir(support, platform))]
    except EngineError:  # no ffmpeg at all: decode() says so with its fix
        first = []
    parts = first + ([] if platform == "win32" else HOMEBREW)
    rest = [p for p in base.split(os.pathsep) if p and p not in parts]
    return os.pathsep.join(parts + rest)


def decode(src: Path, dest: Path, sr: int = SAMPLE_RATE, timeout: float = 600, cancel=None) -> None:
    """Any audio file to a stereo 32-bit float WAV at `sr`."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part.wav")
    cmd = [ffmpeg(), "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), "-vn", "-ac", "2",
           "-ar", str(sr), "-c:a", "pcm_f32le", "-f", "wav", str(tmp)]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                            **no_window())
    try:
        while True:
            try:
                _, err = proc.communicate(timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                if cancel is not None and cancel():
                    proc.kill()
                    proc.wait()
                    tmp.unlink(missing_ok=True)
                    from .errors import Canceled
                    raise Canceled() from None
                timeout -= 0.25
                if timeout <= 0:
                    proc.kill()
                    raise EngineError("ffmpeg took too long to decode the audio", None, 500) from None
    finally:
        if proc.poll() is None:
            proc.kill()
    if proc.returncode != 0:
        tmp.unlink(missing_ok=True)
        raise EngineError(f"ffmpeg could not decode the audio: {err.decode(errors='replace').strip()[:300]}",
                          "The download may be damaged; retry the job.", 500)
    replace(tmp, dest)


def peaks(data: np.ndarray, points: int) -> list[float]:
    """The largest |sample| of every channel in each of `points` equal spans, 0..1 of full scale."""
    m = np.abs(data).max(axis=1) if data.ndim == 2 else np.abs(data)
    if len(m) == 0:
        return [0.0] * points
    edges = np.linspace(0, len(m), points + 1).astype(np.int64)
    out = np.zeros(points, dtype=np.float32)
    for i in range(points):
        a, b = edges[i], max(edges[i + 1], edges[i] + 1)
        out[i] = m[a:min(b, len(m))].max() if a < len(m) else 0.0
    return [round(float(v), 4) for v in np.clip(out, 0, 1)]
