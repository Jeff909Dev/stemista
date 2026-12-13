"""Ids, JSON files and folder names."""
from __future__ import annotations

import datetime as dt
import json
import re
import secrets
from pathlib import Path

ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"  # no 0/o or 1/l


def new_id(length: int = 8) -> str:
    return "".join(secrets.choice(ALPHABET) for _ in range(length))


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def write_json(path: Path, data) -> None:
    """Writes beside the file and renames it into place, so a crash leaves the old file whole."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    tmp.replace(path)


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def folder_name(title: str) -> str:
    """A title as a folder name: no slashes, colons or control characters, at most 120 characters."""
    name = re.sub(r"[/\\:\x00-\x1f]+", " ", title)
    name = re.sub(r"\s+", " ", name).strip().strip(".") or "Untitled"
    return name[:120].rstrip()


def free_folder(parent: Path, title: str) -> Path:
    """parent/<title>, or parent/<title> (2), (3)... when taken."""
    base = folder_name(title)
    candidate, n = parent / base, 2
    while candidate.exists():
        candidate, n = parent / f"{base} ({n})", n + 1
    return candidate
