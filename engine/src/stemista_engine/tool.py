"""Builds stemista-render (engine/tools/render/render.cpp against the vendored signalsmith-stretch) with clang++:
stemista-render on the Mac (with Accelerate), stemista-render.exe on Windows (clang++ against the MSVC libraries,
the C runtime linked in, so the installer ships it alone). On Windows Visual Studio's own clang++ comes first: its
C++ library refuses an older clang (STL1000), like the LLVM a build machine may have on PATH.

    uv run --directory engine python -m stemista_engine.tool build

A stamp of the sources and the command says whether the build is current, so rerunning it changes nothing on a
machine that is set up, and an edited render.cpp is rebuilt. STEMISTA_RENDER_TOOL points the engine at another
binary.
"""
from __future__ import annotations

import functools
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from .files import replace
from .procs import no_window

ROOT = Path(__file__).resolve().parents[2] / "tools" / "render"
SOURCE = ROOT / "render.cpp"
THIRD_PARTY = ROOT / "third_party"
BUILD = ROOT / "build"
NAME = "stemista-render"


def binary(platform: str = sys.platform) -> Path:
    """Where the build puts the tool."""
    return BUILD / (f"{NAME}.exe" if platform == "win32" else NAME)


def tool_path() -> Path:
    override = os.environ.get("STEMISTA_RENDER_TOOL")
    return Path(override) if override else binary()


@functools.cache
def visual_studio_clang() -> str | None:
    """clang++ of the newest Visual Studio with its Clang tools (vswhere finds it), or None."""
    root = Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)"))
    vswhere = root / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if not vswhere.is_file():
        return None
    done = subprocess.run([str(vswhere), "-latest", "-products", "*", "-find", "VC\\Tools\\Llvm\\x64\\bin\\clang++.exe"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", **no_window())
    found = [line.strip() for line in done.stdout.splitlines() if line.strip()]
    return next((f for f in found if Path(f).is_file()), None)


def _command(out: Path, platform: str = sys.platform) -> list[str]:
    compiler = (visual_studio_clang() if platform == "win32" else None) or shutil.which("clang++") \
        or shutil.which("c++") or "clang++"
    flags = ["-std=c++17", "-O3", "-DNDEBUG", "-I", str(THIRD_PARTY)]
    if platform == "darwin":
        flags = [*flags, "-DSIGNALSMITH_USE_ACCELERATE"]
        link = ["-framework", "Accelerate"]
    elif platform == "win32":  # the static C runtime: no Visual C++ Redistributable needed on the user's PC
        flags = [*flags, "-fms-runtime-lib=static"]
        if compiler != visual_studio_clang():  # another clang: let the C++ library take it (the tool uses little)
            flags.append("-D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH")
        link = []
    else:
        link = []
    return [compiler, *flags, str(SOURCE), *link, "-o", str(out)]


def _stamp() -> str:
    digest = hashlib.sha256(SOURCE.read_bytes())
    for header in sorted(THIRD_PARTY.rglob("*.h")):
        digest.update(header.read_bytes())
    return json.dumps({"sources": digest.hexdigest(), "command": " ".join(_command(binary())[1:-2])})


def current() -> bool:
    tool, stamp = binary(), BUILD / f"{NAME}.stamp"
    return tool.exists() and stamp.exists() and stamp.read_text(encoding="utf-8") == _stamp()


def build(quiet: bool = False) -> Path:
    """The tool, compiled when missing or stale."""
    tool = binary()
    if current():
        if not quiet:
            print(f"{NAME} is current: {tool}")
        return tool
    BUILD.mkdir(parents=True, exist_ok=True)
    part = tool.with_name(f"{NAME}.part{tool.suffix}")
    done = subprocess.run(_command(part), capture_output=True, text=True, encoding="utf-8", errors="replace",
                          **no_window())
    if done.returncode != 0:
        raise RuntimeError(f"building {NAME} failed:\n{done.stderr}")
    replace(part, tool)
    (BUILD / f"{NAME}.stamp").write_text(_stamp(), encoding="utf-8")
    if not quiet:
        print(f"built {tool}")
    return tool


if __name__ == "__main__":
    if sys.argv[1:] == ["build"]:
        build()
    else:
        print("usage: python -m stemista_engine.tool build", file=sys.stderr)
        sys.exit(2)
