"""engine.json: how the plugin starts the engine when GET /health fails.

    uv run --directory engine python -m stemista_engine.launch install

writes engine.json in the engine's folder (paths.py: Application Support on the Mac, AppData/Local on Windows)
pointing at this virtualenv's Python. The plugin runs `python args...` detached (on Windows with CREATE_NO_WINDOW),
logs to engine.log in the logs folder and sets STEMISTA_PORT to `port`. The file is ASCII: a path with other
letters is written as JSON escapes, which every reader decodes the same.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from .paths import default_paths

MODULE = "stemista_engine"
ARGS = ["-m", MODULE]
PORT = 9882


def write_engine_json(path: Path | None = None, python: str | None = None, port: int = PORT) -> dict:
    path = path or default_paths().engine_json
    spec = {"python": python or sys.executable, "args": ARGS, "module": MODULE, "port": port}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(spec, indent=2) + "\n", encoding="ascii")
    return spec


def main(argv: list[str]) -> int:
    if argv == ["install"]:
        spec = write_engine_json()
        default_paths().logs.mkdir(parents=True, exist_ok=True)
        print(f"wrote {default_paths().engine_json}: {json.dumps(spec)}")
        return 0
    print("usage: python -m stemista_engine.launch install", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
