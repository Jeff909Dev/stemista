"""What the engine needs to start a program, or to find one it can start, on both platforms.

On Windows no program the engine starts may open a console window: the plugin starts the engine with
CREATE_NO_WINDOW (a console without a window, which every child inherits), and each child the engine starts itself
asks for the same."""
from __future__ import annotations

import os
import subprocess
import sys

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)


def no_window(platform: str = sys.platform) -> dict:
    """Extra arguments for subprocess.Popen and subprocess.run: CREATE_NO_WINDOW on Windows, nothing elsewhere."""
    return {"creationflags": CREATE_NO_WINDOW} if platform == "win32" else {}


def runnable(path: str | os.PathLike, platform: str = sys.platform) -> bool:
    """A program that can be started: executable on the Mac, an existing file on Windows (which has no x bit)."""
    return os.path.isfile(path) if platform == "win32" else os.access(path, os.X_OK)
