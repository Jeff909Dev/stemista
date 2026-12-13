"""Where audio, stems and beats come from: the real provider (yt-dlp, audio-separator, Beat This!) or the fake one
(STEMISTA_PROVIDER=fake: synthesized songs, no network, no models)."""
from __future__ import annotations

import os

from .base import Control, Downloaded, Provider, Tracked


def make_provider(name: str | None = None) -> Provider:
    name = name or os.environ.get("STEMISTA_PROVIDER", "real")
    if name == "fake":
        from .fake import FakeProvider
        return FakeProvider.from_env()
    from .real import RealProvider
    return RealProvider()


__all__ = ["Control", "Downloaded", "Provider", "Tracked", "make_provider"]
