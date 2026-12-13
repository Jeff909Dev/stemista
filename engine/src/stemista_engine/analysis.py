"""A song's analysis.json: the tracker's raw output and the drum onsets, the grid fixes and the key, from which the
wire Analysis is computed. The raw output is never changed, so every grid fix can be undone."""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import grid as gridlib
from .files import read_json, write_json
from .grid import Fixes, Grid
from .key import with_override
from .models import Analysis, Key, KeyResult, TempoPoint

VERSION = 1


@dataclass
class AnalysisState:
    beats: list[float]  # the tracker's beats, seconds
    downbeats: list[float]
    exact: bool  # the beats are ground truth (fake provider): no snap to the drums
    duration: float
    key: KeyResult
    onsets: list[float] = field(default_factory=list)  # drum onsets, seconds (the snap)
    strengths: list[float] = field(default_factory=list)
    levels: list[float] = field(default_factory=list)  # each tracked beat's level in the mix, dB
    fixes: Fixes = Fixes()

    def grid(self) -> Grid:
        snap = not self.exact and len(self.onsets) > 0
        return gridlib.build(self.beats, self.downbeats, self.duration, self.fixes,
                             np.array(self.onsets) if snap else None, np.array(self.strengths) if snap else None,
                             tracked=not self.exact, levels=self.levels or None)

    def analysis(self) -> Analysis:
        g = self.grid()
        return Analysis(bpm=g.bpm, beats_per_bar=4, beats=[round(float(b), 6) for b in g.beats],
                        downbeats=[round(t, 6) for t in g.downbeats()], first_downbeat_sec=round(g.first_downbeat, 6),
                        pre_bars=g.pre_bars, bars=g.bars,
                        tempo_curve=[TempoPoint(bar=b, bpm=v) for b, v in g.tempo_curve()],
                        drift_bpm=g.drift, grid_confidence=g.confidence, free_bars=g.free_bars(), key=self.key)

    def fix_grid(self, op: str) -> "AnalysisState":
        return AnalysisState(**{**self.__dict__, "fixes": self.fixes.apply(op)})

    def fix_key(self, key: Key | None) -> "AnalysisState":
        return AnalysisState(**{**self.__dict__, "key": with_override(self.key, key)})

    # -- analysis.json ------------------------------------------------------------------------------------------

    def save(self, path: Path) -> Analysis:
        analysis = self.analysis()
        write_json(path, {
            "version": VERSION,
            "raw": {"beats": [float(b) for b in self.beats], "downbeats": [float(b) for b in self.downbeats],
                    "exact": self.exact},
            "durationSec": self.duration,
            "onsets": {"times": [float(t) for t in self.onsets], "strengths": [float(s) for s in self.strengths]},
            "levels": [float(v) for v in self.levels],
            "fixes": {"tempo": self.fixes.tempo, "downbeat": self.fixes.downbeat},
            "key": self.key.dump(),
            "analysis": analysis.dump(),
        })
        return analysis

    @staticmethod
    def load(path: Path) -> "AnalysisState | None":
        data = read_json(path)
        if not data or data.get("version") != VERSION:
            return None
        return AnalysisState(
            beats=list(data["raw"]["beats"]), downbeats=list(data["raw"]["downbeats"]), exact=bool(data["raw"]["exact"]),
            duration=float(data["durationSec"]), key=KeyResult.model_validate(data["key"]),
            onsets=list(data["onsets"]["times"]), strengths=list(data["onsets"]["strengths"]),
            levels=list(data.get("levels", [])),
            fixes=Fixes(int(data["fixes"]["tempo"]), int(data["fixes"]["downbeat"])),
        )

    @staticmethod
    def saved_analysis(path: Path) -> Analysis | None:
        data = read_json(path)
        return Analysis.model_validate(data["analysis"]) if data and "analysis" in data else None
