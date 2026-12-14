"""Where the engine keeps its files on Windows, the names it gives song folders there, how it starts programs without
a console window, and where it finds Live's User Libraries. Every Windows branch takes the platform as an argument,
so these run on the Mac too."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from stemista_engine import audio, bridge, procs, tool
from stemista_engine.clips import clip_folder
from stemista_engine.files import NAME_MAX, folder_name, free_folder
from stemista_engine.models import BeatRange
from stemista_engine.paths import default_paths, log_hint


def test_windows_keeps_its_files_in_appdata_local_under_the_home_folder(tmp_path, monkeypatch):
    me = tmp_path / "me"
    monkeypatch.setenv("STEMISTA_HOME", str(me))
    paths = default_paths("win32")
    assert paths.home == me
    assert paths.support == me / "AppData" / "Local" / "Stemista"
    assert paths.logs == me / "AppData" / "Local" / "Stemista" / "Logs"
    assert paths.engine_json == me / "AppData" / "Local" / "Stemista" / "engine.json"
    assert paths.expand("~/Music/Stemista") == me / "Music" / "Stemista"
    assert paths.expand("~\\Music\\Stemista") == me / "Music" / "Stemista"


def test_the_mac_keeps_its_files_where_it_always_did(tmp_path, monkeypatch):
    monkeypatch.setenv("STEMISTA_HOME", str(tmp_path / "me"))
    paths = default_paths("darwin")
    assert paths.support == tmp_path / "me" / "Library" / "Application Support" / "Stemista"
    assert paths.logs == tmp_path / "me" / "Library" / "Logs" / "Stemista"


@pytest.mark.parametrize("value, expected", [
    ("{abs}", "{abs}"),  # a folder from the root: used
    ("~", "{real}"), ("~/stand-in", "{real}/stand-in"), ("~\\stand-in", "{real}/stand-in"),  # ~ is the real home
    ("relative/home", "{real}"), ("stand-in", "{real}"), ("~other/home", "{real}"),  # not absolute: ignored
    ("", "{real}"),
])
def test_stemista_home_counts_only_as_an_absolute_folder_as_the_plugin_reads_it(value, expected, tmp_path,
                                                                                    monkeypatch):
    """The plug-in honours STEMISTA_HOME only when it is absolute: the engine reads it the same way, after turning a
    leading ~ into the user's home, so the two never look for engine.json in different folders."""
    real = tmp_path / "real home"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: real))
    absolute = tmp_path / "stand-in home"
    fill = lambda text: text.format(abs=absolute, real=real)
    monkeypatch.setenv("STEMISTA_HOME", fill(value))
    assert default_paths().home == Path(fill(expected))


def test_fixes_name_the_platforms_log():
    assert log_hint("darwin") == "~/Library/Logs/Stemista/engine.log"
    assert log_hint("win32") == "%LOCALAPPDATA%\\Stemista\\Logs\\engine.log"


@pytest.mark.parametrize("title, name", [
    ('a<b>:c"d|e?f*g. ', "a b c d e f g"),
    ("AC/DC: Back In Black", "AC DC Back In Black"),
    ("...Baby One More Time...", "Baby One More Time"),
    ("Trailing dots and spaces . . .", "Trailing dots and spaces"),
    ("CON", "_CON"), ("nul", "_nul"), ("Com1", "_Com1"), ("LPT9.mix", "_LPT9.mix"), ("con .txt", "_con .txt"),
    ("Console", "Console"), ("COM10", "COM10"),
    ("José Ñandú – 東京 (Extended Mix)", "José Ñandú – 東京 (Extended Mix)"),
    ("\x00\x1f", "Untitled"), ("???", "Untitled"),
])
def test_a_song_title_always_makes_a_folder_windows_accepts(title, name):
    assert folder_name(title) == name


def test_a_long_title_is_cut_without_leaving_a_dot_or_space_at_the_end():
    assert len(folder_name("x" * 300)) == NAME_MAX == 80
    cut = folder_name("a" * 78 + ". tail")
    assert len(cut) <= 80 and not cut.endswith((".", " "))


def test_every_wav_of_a_long_title_stays_under_windows_path_limit():
    """The longest file the engine writes for a song (a clip's WAV while it is written) under a 40-letter user name
    and a 300-letter title: well under Windows' 260 characters."""
    stems = Path("C:/", "Users", "u" * 40, "Music", "Stemista")
    song = stems / f"{folder_name('t' * 300)} (12)"
    longest = clip_folder(song, "633ff009fcd0", BeatRange(start_beat=12800, end_beat=16000)) / "vocals.wav.part.wav"
    assert len(str(longest)) <= 220


def test_a_taken_folder_gets_a_number(tmp_path):
    (tmp_path / "_CON").mkdir()
    assert free_folder(tmp_path, "CON") == tmp_path / "_CON (2)"


def test_programs_start_without_a_console_window_on_windows_only():
    assert procs.no_window("darwin") == {}
    assert procs.no_window("linux") == {}
    assert procs.no_window("win32") == {"creationflags": 0x08000000}
    if os.name == "nt":
        assert procs.no_window() == {"creationflags": subprocess.CREATE_NO_WINDOW}


def test_a_program_is_runnable_when_executable_or_on_windows_when_it_exists(tmp_path):
    script = tmp_path / "tool"
    script.write_text("x", encoding="utf-8")
    assert procs.runnable(script, "win32")
    assert not procs.runnable(tmp_path / "missing.exe", "win32")
    if os.name != "nt":
        assert not procs.runnable(script, "darwin")
        script.chmod(0o755)
        assert procs.runnable(script, "darwin")


def test_windows_links_the_engines_ffmpeg_as_ffmpeg_exe(tmp_path, monkeypatch):
    """audio-separator runs `ffmpeg` by name; on Windows the engine's own ffmpeg (ffmpeg-win-....exe) is hard-linked
    into <support>/bin as ffmpeg.exe, and linked again when the engine's ffmpeg changes."""
    exe = tmp_path / "imageio" / "ffmpeg-win-x86_64-v7.1.exe"
    exe.parent.mkdir()
    exe.write_bytes(b"ffmpeg one")
    monkeypatch.setattr(audio, "ffmpeg", lambda platform="win32": str(exe))
    support = tmp_path / "support"
    folder = audio.ffmpeg_dir(support, "win32")
    assert folder == support / "bin"
    linked = folder / "ffmpeg.exe"
    assert linked.read_bytes() == b"ffmpeg one" and os.path.samefile(linked, exe)
    assert audio.ffmpeg_dir(support, "win32") == folder and os.path.samefile(linked, exe)  # idempotent
    exe.unlink()
    exe.write_bytes(b"ffmpeg two, updated")  # a new file where the old one was
    audio.ffmpeg_dir(support, "win32")
    assert linked.read_bytes() == b"ffmpeg two, updated"
    assert [p.name for p in folder.iterdir()] == ["ffmpeg.exe"]


def test_windows_copies_ffmpeg_where_the_volume_has_no_hard_links(tmp_path, monkeypatch):
    exe = tmp_path / "ffmpeg-win-x86_64-v7.1.exe"
    exe.write_bytes(b"ffmpeg")

    def no_link(src, dst):
        raise OSError("hard links are not supported on this volume")

    monkeypatch.setattr(audio, "ffmpeg", lambda platform="win32": str(exe))
    monkeypatch.setattr(os, "link", no_link)
    folder = audio.ffmpeg_dir(tmp_path / "support", "win32")
    assert (folder / "ffmpeg.exe").read_bytes() == b"ffmpeg"
    assert not os.path.samefile(folder / "ffmpeg.exe", exe)
    before = (folder / "ffmpeg.exe").stat().st_mtime_ns
    audio.ffmpeg_dir(tmp_path / "support", "win32")  # the copy is current: left alone
    assert (folder / "ffmpeg.exe").stat().st_mtime_ns == before


def test_an_ffmpeg_named_so_is_used_where_it_is(tmp_path, monkeypatch):
    exe = tmp_path / "bin" / "ffmpeg.exe"
    exe.parent.mkdir()
    exe.write_bytes(b"ffmpeg")
    monkeypatch.setattr(audio, "ffmpeg", lambda platform="win32": str(exe))
    assert audio.ffmpeg_dir(tmp_path / "support", "win32") == exe.parent
    assert not (tmp_path / "support").exists()


def test_windows_path_has_no_homebrew(tmp_path, monkeypatch):
    exe = tmp_path / "ffmpeg.exe"
    exe.write_bytes(b"ffmpeg")
    monkeypatch.setattr(audio, "ffmpeg", lambda platform="win32": str(exe))
    path = audio.tool_path(tmp_path, os.pathsep.join(["/windows/system32", "/windows"]), "win32")
    assert path.split(os.pathsep) == [str(tmp_path), "/windows/system32", "/windows"]
    assert "homebrew" not in path


def test_windows_builds_the_render_tool_with_the_static_c_runtime():
    command = tool._command(Path("out.exe"), "win32")
    assert "-fms-runtime-lib=static" in command and "-framework" not in command
    assert "-DSIGNALSMITH_USE_ACCELERATE" not in command
    mac = tool._command(Path("out"), "darwin")
    assert "-fms-runtime-lib=static" not in mac and mac[-4:-2] == ["-framework", "Accelerate"]
    assert tool.binary("win32").name == "stemista-render.exe" and tool.binary("darwin").name == "stemista-render"


LIBRARY_CFG = """<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12049">
  <ContentLibrary>
    <UserLibrary>
      <LibraryProject>
        <ProjectPath Value="{path}" />
        <ProjectName Value="User Library" />
      </LibraryProject>
    </UserLibrary>
  </ContentLibrary>
</Ableton>
"""


def test_windows_finds_every_live_versions_user_library_then_the_default(tmp_path):
    home = tmp_path / "José Ñ"
    custom = tmp_path / "Música y más" / "Ableton Projects"
    for version, where in (("Live 12.1", custom), ("Live 11.3.4", home / "Documents" / "Ableton")):
        cfg = home / "AppData" / "Roaming" / "Ableton" / version / "Preferences" / "Library.cfg"
        cfg.parent.mkdir(parents=True)
        cfg.write_text(LIBRARY_CFG.format(path=str(where)), encoding="utf-8")
    broken = home / "AppData" / "Roaming" / "Ableton" / "Live 10.1" / "Preferences" / "Library.cfg"
    broken.parent.mkdir(parents=True)
    broken.write_text("<not xml", encoding="utf-8")
    found = bridge.user_libraries(home, "win32")
    assert found == [home / "Documents" / "Ableton" / "User Library", custom / "User Library",
                     home / "Documents" / "Ableton" / "User Library"]


def test_the_mac_reads_library_cfg_where_it_always_did(tmp_path):
    cfg = tmp_path / "Library" / "Preferences" / "Ableton" / "Live 12.1" / "Library.cfg"
    cfg.parent.mkdir(parents=True)
    cfg.write_text(LIBRARY_CFG.format(path=str(tmp_path / "Projects")), encoding="utf-8")
    assert bridge.user_libraries(tmp_path, "darwin") == [tmp_path / "Projects" / "User Library",
                                                         tmp_path / "Music" / "Ableton" / "User Library"]


class FakeWorker:
    """Stands in for subprocess.Popen of the separation worker (any other program runs for real): each start plays
    the next run's stdout lines and stderr, and remembers the environment it was given."""

    def __init__(self, runs, popen):
        self.runs, self.envs, self.popen = list(runs), [], popen

    def __call__(self, cmd, **kwargs):
        if "stemista_engine.worker" not in cmd:
            return self.popen(cmd, **kwargs)
        self.envs.append(kwargs.get("env") or {})
        out, err = self.runs.pop(0)
        return FakeProcess(out, err)


class FakeProcess:
    def __init__(self, out, err):
        import json
        self.stdout = iter([json.dumps(m) + "\n" for m in out])
        self.stderr = iter(err.splitlines(keepends=True))
        self.returncode = 0 if any("result" in m for m in out) else 1

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        return self.returncode

    def kill(self):
        pass


RESULT = {"beats": [0.5, 1.0], "downbeats": [0.5]}
TORCH_CUDA_TRACEBACK = (
    'Traceback (most recent call last):\n'
    '  File "C:\\Stemista\\engine-venv\\Lib\\site-packages\\torch\\cuda\\__init__.py", line 372, in _lazy_init\n'
    '  File "C:\\Stemista\\engine-venv\\Lib\\site-packages\\nvidia\\cudnn\\__init__.py", line 1\n')


@pytest.mark.parametrize("device, out, err, retried", [
    ("cuda", [{"error": "OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB"}], "", True),
    ("cuda", [{"error": "RuntimeError: CUDA error: no kernel image is available for execution on the device"}], "",
     True),
    ("cuda", [{"error": "RuntimeError: cuDNN error: CUDNN_STATUS_INTERNAL_ERROR"}], "", True),
    ("cuda", [{"error": "RuntimeError: CUDA error: CUBLAS_STATUS_EXECUTION_FAILED when calling cublasSgemm"}], "",
     True),
    ("cuda", [], TORCH_CUDA_TRACEBACK + "RuntimeError: CUDA error: an illegal memory access was encountered\n", True),
    # failures that are not the GPU's, though their traceback runs through torch\cuda and nvidia\cudnn
    ("cuda", [{"error": "LibsndfileError: Error opening 'source.wav': Format not recognised."}],
     TORCH_CUDA_TRACEBACK, False),
    ("cuda", [], TORCH_CUDA_TRACEBACK + "OSError: [Errno 28] No space left on device\n", False),
    # a CUDA-looking error from a worker that did not run on CUDA
    ("cpu", [{"error": "OutOfMemoryError: CUDA out of memory."}], "", False),
    ("mps", [{"error": "RuntimeError: MPS backend out of memory"}], "", False),
    (None, [{"error": "RuntimeError: CUDA error: out of memory"}], "", False),
])
def test_only_a_step_that_failed_on_the_nvidia_gpu_runs_again_on_the_cpu(device, out, err, retried, tmp_path,
                                                                          monkeypatch):
    from stemista_engine.errors import EngineError
    from stemista_engine.providers import real
    from stemista_engine.providers.base import Control

    said = ([{"device": device}] if device else []) + out
    worker = FakeWorker([(said, err), ([{"device": "cpu"}, {"result": RESULT}], "")], real.subprocess.Popen)
    monkeypatch.setattr(real.subprocess, "Popen", worker)
    provider = real.RealProvider(models=tmp_path)
    if retried:
        tracked = provider.beats(tmp_path / "source.wav", tmp_path, Control())
        assert tracked.beats == RESULT["beats"]
        assert len(worker.envs) == 2 and worker.envs[1]["CUDA_VISIBLE_DEVICES"] == ""
        assert "CUDA_VISIBLE_DEVICES" not in worker.envs[0] or worker.envs[0]["CUDA_VISIBLE_DEVICES"] != ""
    else:
        with pytest.raises(EngineError):
            provider.beats(tmp_path / "source.wav", tmp_path, Control())
        assert len(worker.envs) == 1


def test_windows_looks_for_the_default_library_where_onedrive_moved_documents(tmp_path, monkeypatch):
    """Live and the installer put the default User Library in the shell's Documents folder, which OneDrive may
    have moved; ~/Documents is still looked at when it differs."""
    onedrive = tmp_path / "OneDrive" / "Documents"
    monkeypatch.setattr(bridge, "windows_documents", lambda: onedrive)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    assert bridge.user_libraries(platform="win32") == [onedrive / "Ableton" / "User Library",
                                                       tmp_path / "Documents" / "Ableton" / "User Library"]
    monkeypatch.setattr(bridge, "windows_documents", lambda: tmp_path / "Documents")
    assert bridge.user_libraries(platform="win32") == [tmp_path / "Documents" / "Ableton" / "User Library"]
    if os.name == "nt":  # the real shell answers with a folder that exists
        monkeypatch.undo()
        assert bridge.windows_documents() is not None and bridge.windows_documents().is_dir()
