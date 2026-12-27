"""STEMISTA_PROVIDER=fake: no network, no models. A "download" synthesizes a ~40-bar house groove at 123.6 BPM
drifting +-0.4 BPM (synth.fake_song) in a key taken from the video id, the "separation" writes its parts as
stems, and the beats are the synthesis' ground truth. Grid, key, render and send run for real on it.

Video ids drive it: "k09m......." is A minor (k + two-digit root + m/M), any other id hashes to a key; ids
starting "private", "agelimit" and "gone" fail like private, age-restricted and removed videos. A playlist expands
to three videos, one whose id ends in "_" and digits to that many. STEMISTA_FAKE_BARS sets the length, STEMISTA_FAKE_DELAY the seconds each step takes (default
0.5, so a UI sees every state).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path

import numpy as np

from .. import audio
from ..errors import EngineError
from ..key import label
from ..links import Link
from ..models import Key, LAYOUTS, ModelsHealth
from ..synth import fake_song
from .base import Control, Downloaded, Tracked

KEY_ID = re.compile(r"^k(\d\d)([mM])")


def fake_key(video_id: str) -> Key:
    m = KEY_ID.match(video_id)
    if m and int(m.group(1)) < 12:
        return Key(root=int(m.group(1)), mode="minor" if m.group(2) == "m" else "major")
    h = int(hashlib.sha1(video_id.encode()).hexdigest(), 16)
    return Key(root=h % 12, mode="minor" if (h // 12) % 4 else "major")  # mostly minor, like house


class FakeProvider:
    name = "fake"

    def __init__(self, bars: int = 40, delay: float = 0.0):
        self.bars = bars
        self.delay = delay

    @classmethod
    def from_env(cls) -> "FakeProvider":
        return cls(bars=int(os.environ.get("STEMISTA_FAKE_BARS", "40")),
                   delay=float(os.environ.get("STEMISTA_FAKE_DELAY", "0.5")))

    def _wait(self, ctl: Control, steps: int = 5) -> None:
        for i in range(steps):
            ctl.progress(i / steps)
            if self.delay:
                time.sleep(self.delay / steps)
        ctl.progress(1.0)

    def expand(self, link: Link, limit: int) -> tuple[list[tuple[str, str | None]], int]:
        if link.kind == "video":
            return [(link.url, None)], 0
        length = re.search(r"_(\d+)$", link.id)
        total = int(length.group(1)) if length else 3
        videos = []
        for i in range(min(total, limit)):
            h = hashlib.sha1(f"{link.id}/{i}".encode()).hexdigest()
            videos.append((Link("video", f"k{int(h[:2], 16) % 12:02d}m{h[2:9]}").url, f"Fake Playlist Track {i + 1}"))
        return videos, total - len(videos)

    def download(self, url: str, work: Path, ctl: Control) -> Downloaded:
        video = url.rsplit("=", 1)[-1]
        if video.startswith("private"):
            raise EngineError("This video is private", "Ask the owner to make it public or unlisted.", 422)
        if video.startswith("agelimit"):
            raise EngineError("This video is age-restricted and YouTube asks to sign in",
                              "Pick another upload of the song.", 422)
        if video.startswith("gone"):
            raise EngineError("This video is unavailable", "Check the link; the video may have been removed.", 422)
        key = fake_key(video)
        title = f"Fake Groove {video} ({label(key)})"
        ctl.title(title)
        self._wait(ctl.part(0, 0.5))
        seed = int(hashlib.sha1(video.encode()).hexdigest()[:8], 16)
        song = fake_song(root=key.root, mode=key.mode, bars=self.bars, seed=seed)
        parts = work / "fake"
        parts.mkdir(parents=True, exist_ok=True)
        for name, data in song.parts.items():
            audio.write(parts / f"{name}.wav", data, audio.SAMPLE_RATE)
        (parts / "truth.json").write_text(json.dumps({
            "beats": song.beats.tolist(), "downbeats": song.downbeats.tolist(), "root": key.root, "mode": key.mode}),
            encoding="utf-8")
        mix = song.mix
        audio.write(work / "source.wav", mix, audio.SAMPLE_RATE)
        ctl.progress(1.0)
        return Downloaded(wav=work / "source.wav", title=title, duration=len(mix) / audio.SAMPLE_RATE)

    def separate(self, source: Path, work: Path, out: Path, layout: int, quality: str, ctl: Control) -> dict[str, Path]:
        parts = {p.stem: audio.read(p)[0] for p in (work / "fake").glob("*.wav")}
        self._wait(ctl.part(0, 0.8))
        stems = {
            "vocals": parts["vocals"], "drums": parts["drums"], "bass": parts["bass"],
        }
        if layout == 6:
            stems.update(piano=parts["stabs"], guitar=parts["arp"], other=parts["pad"])
        else:
            stems["other"] = (parts["stabs"] + parts["arp"] + parts["pad"]).astype(np.float32)
        out.mkdir(parents=True, exist_ok=True)
        paths = {}
        for stem in LAYOUTS[layout]:
            paths[stem] = out / f"{stem}.wav"
            audio.write(paths[stem], stems[stem], audio.SAMPLE_RATE)
        ctl.progress(1.0)
        return paths

    def beats(self, source: Path, work: Path, ctl: Control) -> Tracked:
        truth = json.loads((work / "fake" / "truth.json").read_text(encoding="utf-8"))
        self._wait(ctl)
        return Tracked(beats=truth["beats"], downbeats=truth["downbeats"], exact=True)

    def models(self, layout: int, quality: str) -> ModelsHealth:
        return ModelsHealth(ready=True, missing=[])
