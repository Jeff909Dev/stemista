"""Settings (shared/engine-api.ts Settings), in Application Support/settings.json."""
from __future__ import annotations

import threading

from .files import read_json, write_json
from .models import Settings
from .paths import Paths

DEFAULT = Settings(layout=4, quality="fast", stems_folder="~/Music/Stemista")


class SettingsStore:
    def __init__(self, paths: Paths):
        self.paths = paths
        self._lock = threading.Lock()

    def get(self) -> Settings:
        data = read_json(self.paths.settings)
        if not data:
            return DEFAULT
        try:
            return Settings.model_validate({**DEFAULT.dump(), **data})
        except ValueError:
            return DEFAULT

    def put(self, settings: Settings) -> Settings:
        with self._lock:
            write_json(self.paths.settings, settings.dump())
        return settings
