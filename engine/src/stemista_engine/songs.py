"""Songs: the index in Application Support (songs.json: id -> folder) and each song's folder.

    <stemsFolder>/<Title>/
        song.json        the Song without its analysis
        analysis.json    analysis.AnalysisState: raw tracker output, fixes, key, the Analysis
        source.wav       48 kHz stereo float
        stems/<stem>.wav same length as source.wav, sample-aligned
        renders/<renderId>/<stem>.wav, render.json
        clips/<renderId>-<startBeat>-<endBeat>/<stem>.wav   SEND = LOOP's cuts (clips.py)
"""
from __future__ import annotations

import threading
from pathlib import Path

from .analysis import AnalysisState
from .errors import not_found
from .files import read_json, write_json
from .models import Song
from .paths import Paths


class SongStore:
    def __init__(self, paths: Paths):
        self.paths = paths
        self._lock = threading.RLock()
        self._cache: dict[str, Song] = {}

    def _index(self) -> list[dict]:
        return read_json(self.paths.songs, []) or []

    def add(self, song: Song, state: AnalysisState) -> Song:
        folder = Path(song.folder)
        with self._lock:
            analysis = state.save(folder / "analysis.json")
            song = song.model_copy(update={"analysis": analysis})
            data = song.dump()
            data.pop("analysis")
            write_json(folder / "song.json", data)
            index = [e for e in self._index() if e["id"] != song.id]
            index.append({"id": song.id, "folder": str(folder)})
            write_json(self.paths.songs, index)
            self._cache[song.id] = song
        return song

    def _read(self, entry: dict) -> Song | None:
        folder = Path(entry["folder"])
        data = read_json(folder / "song.json")
        analysis = AnalysisState.saved_analysis(folder / "analysis.json")
        if not data or analysis is None:
            return None
        try:
            return Song.model_validate({**data, "analysis": analysis.dump()})
        except ValueError:
            return None

    def list(self) -> list[Song]:
        """Every song whose folder is still there, newest first."""
        with self._lock:
            songs = []
            for entry in self._index():
                song = self._cache.get(entry["id"]) or self._read(entry)
                if song is not None and Path(song.folder).exists():
                    self._cache[song.id] = song
                    songs.append(song)
            return sorted(songs, key=lambda s: s.created_at, reverse=True)

    def get(self, song_id: str) -> Song:
        with self._lock:
            song = self._cache.get(song_id)
            if song is None:
                entry = next((e for e in self._index() if e["id"] == song_id), None)
                song = self._read(entry) if entry else None
            if song is None or not Path(song.folder).exists():
                raise not_found(f"Song {song_id}")
            self._cache[song_id] = song
            return song

    def state(self, song: Song) -> AnalysisState:
        state = AnalysisState.load(Path(song.folder) / "analysis.json")
        if state is None:
            raise not_found(f"The analysis of {song.title}")
        return state

    def update(self, song: Song, state: AnalysisState) -> Song:
        with self._lock:
            analysis = state.save(Path(song.folder) / "analysis.json")
            song = song.model_copy(update={"analysis": analysis})
            self._cache[song.id] = song
            return song

    def stems(self, song: Song) -> dict[str, Path]:
        return {f.stem: Path(f.file) for f in song.stems}
