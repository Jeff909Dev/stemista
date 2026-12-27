"""The provider interface and the control a job step reports through."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Protocol

from ..errors import Canceled
from ..links import Link
from ..models import ModelsHealth


class Control:
    """Progress (0..1 within the current state), the title once known, and cancellation."""

    def __init__(self, on_progress: Callable[[float], None] = lambda p: None,
                 on_title: Callable[[str], None] = lambda t: None, canceled: Callable[[], bool] = lambda: False,
                 on_detail: Callable[[dict | None], None] = lambda d: None):
        self._on_progress, self._on_title, self._canceled, self._on_detail = on_progress, on_title, canceled, on_detail

    def detail(self, detail: dict | None) -> None:
        """A sub-step with its own progress ({"label", "progress"}), such as a model download, or None once over."""
        self._on_detail(detail)

    def progress(self, fraction: float) -> None:
        self.check()
        self._on_progress(max(0.0, min(1.0, float(fraction))))

    def title(self, title: str) -> None:
        self._on_title(title)

    @property
    def canceled(self) -> bool:
        return self._canceled()

    def check(self) -> None:
        if self._canceled():
            raise Canceled()

    def part(self, start: float, end: float) -> "Control":
        """A control whose 0..1 is [start, end] of this one's."""
        return Control(lambda p: self._on_progress(start + (end - start) * max(0.0, min(1.0, p))), self._on_title,
                       self._canceled, self._on_detail)


@dataclass
class Downloaded:
    wav: Path  # 48 kHz stereo float
    title: str
    duration: float


@dataclass
class Tracked:
    beats: list[float]
    downbeats: list[float]
    exact: bool = False  # ground truth: no snap to the drums


class Provider(Protocol):
    name: str

    def expand(self, link: Link, limit: int) -> tuple[list[tuple[str, str | None]], int]:
        """A link's videos as (watch url, title or None) and how many it left out: a playlist gives its first `limit`."""

    def download(self, url: str, work: Path, ctl: Control) -> Downloaded: ...

    def separate(self, source: Path, work: Path, out: Path, layout: int, quality: str, ctl: Control) -> dict[str, Path]:
        """The layout's stems as WAVs in `out`, at source.wav's rate (any length; the pipeline fits them)."""

    def beats(self, source: Path, work: Path, ctl: Control) -> Tracked: ...

    def models(self, layout: int, quality: str) -> ModelsHealth: ...
