"""Where the engine keeps its files. STEMISTA_HOME stands in for the user's home folder, so tests and e2e runs keep
everything under one temporary folder and never touch the real ~/Library, AppData or ~/Music.

    Mac      ~/Library/Application Support/Stemista    logs in ~/Library/Logs/Stemista
    Windows  ~/AppData/Local/Stemista                   logs in ~/AppData/Local/Stemista/Logs

On Windows the folder comes from the home folder, not from %LOCALAPPDATA%, so STEMISTA_HOME moves it too; the plugin
and the installer derive it the same way."""
from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Paths:
    home: Path  # "~" in Settings.stemsFolder
    support: Path  # settings, jobs, songs index, engine.json, models, work (see the module's docstring)
    logs: Path  # engine.log, the plugin's and the installer's logs

    @property
    def settings(self) -> Path:
        return self.support / "settings.json"

    @property
    def jobs(self) -> Path:
        return self.support / "jobs.json"

    @property
    def songs(self) -> Path:
        return self.support / "songs.json"

    @property
    def engine_json(self) -> Path:
        return self.support / "engine.json"

    @property
    def models(self) -> Path:
        """Separation and beat models, downloaded on first use. STEMISTA_MODELS points elsewhere (e2e runs)."""
        override = os.environ.get("STEMISTA_MODELS")
        return Path(override).expanduser() if override else self.support / "models"

    @property
    def work(self) -> Path:
        """Scratch space of running jobs: the download before it becomes source.wav, separator outputs."""
        return self.support / "work"

    def expand(self, folder: str) -> Path:
        """A Settings path: "~" is this home folder ("~/Music" or, as Windows writes it, "~\\Music")."""
        return under(self.home, folder) or Path(folder)


def under(home: Path, text: str) -> Path | None:
    """`text` with its leading "~" (alone, "~/..." or "~\\...") as `home`; None when it has none."""
    if text == "~":
        return home
    if text.startswith(("~/", "~\\")):
        return home.joinpath(*[part for part in re.split(r"[\\/]", text[2:]) if part])
    return None


def user_home() -> Path:
    """The user's home folder, or STEMISTA_HOME standing in for it. Like the plug-in, only an absolute
    STEMISTA_HOME counts, once a leading ~ is the real home: anything else is ignored, so the two never look for
    engine.json in different folders."""
    real = Path.home()
    value = os.environ.get("STEMISTA_HOME", "")
    stand_in = under(real, value) or Path(value)
    return stand_in if value and stand_in.is_absolute() else real


def default_paths(platform: str = sys.platform) -> Paths:
    home = user_home()
    if platform == "win32":
        support = home / "AppData" / "Local" / "Stemista"
        return Paths(home=home, support=support, logs=support / "Logs")
    return Paths(home=home, support=home / "Library" / "Application Support" / "Stemista",
                 logs=home / "Library" / "Logs" / "Stemista")


def log_hint(platform: str = sys.platform) -> str:
    """engine.log as the fixes name it to the user."""
    return r"%LOCALAPPDATA%\Stemista\Logs\engine.log" if platform == "win32" else "~/Library/Logs/Stemista/engine.log"
