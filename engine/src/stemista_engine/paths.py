"""Where the engine keeps its files. STEMISTA_HOME stands in for the user's home folder, so tests and e2e runs keep
everything under one temporary folder and never touch the real ~/Library or ~/Music."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Paths:
    home: Path  # "~" in Settings.stemsFolder
    support: Path  # ~/Library/Application Support/Stemista: settings, jobs, songs index, engine.json, models, work
    logs: Path  # ~/Library/Logs/Stemista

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
        """A Settings path: "~" is this home folder."""
        if folder == "~" or folder.startswith("~/"):
            return self.home / folder[2:]
        return Path(folder)


def default_paths() -> Paths:
    root = os.environ.get("STEMISTA_HOME")
    home = Path(root).expanduser() if root else Path.home()
    return Paths(home=home, support=home / "Library" / "Application Support" / "Stemista",
                 logs=home / "Library" / "Logs" / "Stemista")
