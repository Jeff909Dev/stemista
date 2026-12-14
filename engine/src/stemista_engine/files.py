"""Ids, JSON files and folder names."""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import secrets
import sys
import time
from pathlib import Path

ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"  # no 0/o or 1/l


def new_id(length: int = 8) -> str:
    return "".join(secrets.choice(ALPHABET) for _ in range(length))


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


RETRY_S = 1.0  # Windows: how long a rename or a read waits for another thread's open handle to go


def _retrying(action, platform: str = sys.platform):
    """action(), tried again for up to RETRY_S on Windows while it fails with PermissionError: there a file that
    another thread holds open can be neither replaced nor, while it is being replaced, opened."""
    deadline = time.monotonic() + RETRY_S
    while True:
        try:
            return action()
        except PermissionError:
            if platform != "win32" or time.monotonic() > deadline:
                raise
            time.sleep(0.02)


def replace(src: Path, dest: Path) -> None:
    """os.replace(src, dest), patient with Windows' sharing rules (_retrying)."""
    _retrying(lambda: os.replace(src, dest))


def write_json(path: Path, data) -> None:
    """Writes beside the file and renames it into place, so a crash leaves the old file whole."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    replace(tmp, path)


def read_json(path: Path, default=None):
    try:
        return json.loads(_retrying(lambda: path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return default


# Names Windows keeps for devices, with or without an extension ("CON", "nul.txt").
RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
NAME_MAX = 80  # a song's WAVs stay far under Windows' 260-character paths


def folder_name(title: str) -> str:
    """A title as a folder name that macOS and Windows both accept: no slashes, colons, <>"|?* or control
    characters, no dot or space at either end, never a Windows device name (CON, NUL, COM1... get a leading _), at
    most NAME_MAX characters."""
    name = re.sub(r'[/\\:<>"|?*\x00-\x1f]+', " ", title)
    name = re.sub(r"\s+", " ", name).strip(" .") or "Untitled"
    name = name[:NAME_MAX].rstrip(" .")
    if name.split(".")[0].rstrip(" ").upper() in RESERVED:
        name = "_" + name
    return name


def free_folder(parent: Path, title: str) -> Path:
    """parent/<title>, or parent/<title> (2), (3)... when taken."""
    base = folder_name(title)
    candidate, n = parent / base, 2
    while candidate.exists():
        candidate, n = parent / f"{base} ({n})", n + 1
    return candidate
