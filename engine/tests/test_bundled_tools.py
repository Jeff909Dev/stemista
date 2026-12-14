"""The Mac of the installer has no Homebrew, and Windows has no ffmpeg at all: the engine finds the ffmpeg and the
deno that its own environment holds (imageio-ffmpeg and yt-dlp's `deno` extra), after PATH and Homebrew's."""
from __future__ import annotations

import os
import subprocess
import sys

from stemista_engine import audio
from stemista_engine.providers import real

# The PATH a host gives the plugin, and the plugin the engine: Live's on the Mac, Windows' own folders on Windows.
WINDOWS = os.environ.get("SystemRoot", "C:\\Windows")
SHORT_PATH = os.pathsep.join([os.path.join(WINDOWS, "System32"), WINDOWS]) if os.name == "nt" \
    else "/usr/bin:/bin:/usr/sbin:/sbin"


def _no_homebrew(monkeypatch):
    monkeypatch.setenv("PATH", SHORT_PATH)
    real_access = os.access
    monkeypatch.setattr(os, "access", lambda p, m: False if str(p).startswith(("/opt/homebrew", "/usr/local")) else real_access(p, m))


def test_ffmpeg_falls_back_to_the_engines_own(monkeypatch):
    _no_homebrew(monkeypatch)
    path = audio.ffmpeg()
    assert path == audio.bundled_ffmpeg()
    assert "imageio_ffmpeg" in path and os.access(path, os.X_OK)


def test_yt_dlp_gets_the_engines_own_deno(monkeypatch):
    _no_homebrew(monkeypatch)
    runtimes = real._js_runtimes()
    assert "deno" in runtimes
    assert os.access(runtimes["deno"]["path"], os.X_OK)
    assert "node" not in runtimes


def test_a_child_finds_ffmpeg_by_name_with_lives_short_path(monkeypatch, tmp_path):
    """Live starts the plugin, the plugin starts the engine with PATH=/usr/bin:/bin:/usr/sbin:/sbin, and
    audio-separator runs `ffmpeg -version` by name in the separation worker (2026-12-13, the first real job:
    "No such file or directory: 'ffmpeg'"). The engine's own ffmpeg is not even named ffmpeg. The worker is a child
    with that PATH which runs ffmpeg by name, as here (on Windows a program is looked up on its parent's PATH)."""
    _no_homebrew(monkeypatch)
    path = audio.tool_path(tmp_path, SHORT_PATH)
    worker = "import subprocess; print(subprocess.check_output(['ffmpeg', '-version'], text=True))"
    out = subprocess.check_output([sys.executable, "-c", worker], text=True, env={**os.environ, "PATH": path})
    assert out.startswith("ffmpeg version")
    assert path.endswith(SHORT_PATH)


def test_the_separation_worker_inherits_that_path(monkeypatch, tmp_path):
    _no_homebrew(monkeypatch)
    env = real.worker_env(tmp_path)
    import shutil

    found = shutil.which("ffmpeg", path=env["PATH"])
    assert found and os.access(found, os.X_OK)
