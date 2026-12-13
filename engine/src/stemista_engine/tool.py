"""Builds stemista-render (engine/tools/render/render.cpp against the vendored signalsmith-stretch) with clang++.

    uv run --directory engine python -m stemista_engine.tool build

A stamp of the sources and the command says whether the build is current, so rerunning it changes nothing on a
machine that is set up, and an edited render.cpp is rebuilt. STEMISTA_RENDER_TOOL points the engine at another
binary.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / "tools" / "render"
SOURCE = ROOT / "render.cpp"
THIRD_PARTY = ROOT / "third_party"
BUILD = ROOT / "build"
NAME = "stemista-render"


def tool_path() -> Path:
    override = os.environ.get("STEMISTA_RENDER_TOOL")
    return Path(override) if override else BUILD / NAME


def _command(out: Path) -> list[str]:
    compiler = shutil.which("clang++") or shutil.which("c++") or "clang++"
    flags = ["-std=c++17", "-O3", "-DNDEBUG", "-I", str(THIRD_PARTY)]
    if sys.platform == "darwin":
        flags = [*flags, "-DSIGNALSMITH_USE_ACCELERATE"]
        link = ["-framework", "Accelerate"]
    else:
        link = []
    return [compiler, *flags, str(SOURCE), *link, "-o", str(out)]


def _stamp() -> str:
    digest = hashlib.sha256(SOURCE.read_bytes())
    for header in sorted(THIRD_PARTY.rglob("*.h")):
        digest.update(header.read_bytes())
    return json.dumps({"sources": digest.hexdigest(), "command": " ".join(_command(BUILD / NAME)[1:-2])})


def current() -> bool:
    tool, stamp = BUILD / NAME, BUILD / f"{NAME}.stamp"
    return tool.exists() and stamp.exists() and stamp.read_text() == _stamp()


def build(quiet: bool = False) -> Path:
    """The tool, compiled when missing or stale."""
    tool = BUILD / NAME
    if current():
        if not quiet:
            print(f"{NAME} is current: {tool}")
        return tool
    BUILD.mkdir(parents=True, exist_ok=True)
    part = BUILD / f"{NAME}.part"
    done = subprocess.run(_command(part), capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError(f"building {NAME} failed:\n{done.stderr}")
    part.replace(tool)
    (BUILD / f"{NAME}.stamp").write_text(_stamp())
    if not quiet:
        print(f"built {tool}")
    return tool


if __name__ == "__main__":
    if sys.argv[1:] == ["build"]:
        build()
    else:
        print("usage: python -m stemista_engine.tool build", file=sys.stderr)
        sys.exit(2)
