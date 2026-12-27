"""The engine: settings, songs, the job queue, renders and the bridge, wired together. server.py maps the routes of
shared/engine-api.ts onto these methods."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path

from . import __version__, audio, links
from .bridge import PORT as BRIDGE_PORT, BridgeClient, BridgeDown
from .clips import Clipper, check_length
from .errors import EngineError, bad_request, not_found
from .files import read_json, write_json
from .jobs import JobQueue
from .models import (BeatRange, ClipRequest, ClipSet, Health, Job, JobsAdded, JobsRequest, Key, Render, RenderRequest,
                     SendRequest, SendResult, Settings, Song, StemFile)
from .paths import Paths, default_paths
from .pipeline import Pipeline
from .providers import Provider, make_provider
from .render import MIX, Renderer
from .send import plan as send_plan
from .settings import SettingsStore
from .songs import SongStore

log = logging.getLogger("stemista.engine")
MAX_POINTS = 16384
# A playlist adds its first songs up to this many: each takes minutes and hundreds of MB, and a channel has thousands.
MAX_PLAYLIST = 50


class Engine:
    def __init__(self, paths: Paths, provider: Provider, bridge: BridgeClient, renderer: Renderer | None = None):
        self.paths = paths
        self.provider = provider
        self.bridge = bridge
        self.renderer = renderer or Renderer()
        self.clipper = Clipper()
        self.settings = SettingsStore(paths)
        self.songs = SongStore(paths)
        self.pipeline = Pipeline(paths, self.settings, self.songs, provider)
        self.jobs = JobQueue(paths, self.pipeline)

    # -- health and settings -------------------------------------------------------------------------------------

    def health(self) -> Health:
        s = self.settings.get()
        return Health(ok=True, version=__version__, models=self.provider.models(s.layout, s.quality),
                      bridge=self.bridge.health())

    def put_settings(self, settings: Settings) -> Settings:
        folder = settings.stems_folder.strip()
        if not folder or not (folder == "~" or folder.startswith(("~/", "~\\")) or os.path.isabs(folder)):
            raise bad_request(f"STEMS FOLDER {settings.stems_folder!r} is not a full path",
                              "Pick a folder like ~/Music/Stemista.")
        try:
            self.paths.expand(folder).mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise bad_request(f"Cannot use {folder} as the stems folder: {e.strerror}", "Pick a folder you can write to.")
        return self.settings.put(settings.model_copy(update={"stems_folder": folder}))

    # -- jobs ----------------------------------------------------------------------------------------------------

    def submit(self, req: JobsRequest) -> JobsAdded:
        found = links.parse(req.text)
        if not found:
            raise bad_request("No YouTube links in the text",
                              "Paste a video or playlist link.")
        items: list[tuple[str, str | None]] = []
        left_out = 0
        for link in found:
            videos, left = self.provider.expand(link, MAX_PLAYLIST)
            items.extend(videos)
            left_out += left
        return JobsAdded(jobs=self.jobs.submit(links.dedupe_videos(items), req.layout, req.quality), left_out=left_out)

    # -- songs ---------------------------------------------------------------------------------------------------

    def fix_grid(self, song_id: str, op: str) -> Song:
        song = self.songs.get(song_id)
        return self.songs.update(song, self.songs.state(song).fix_grid(op))

    def fix_key(self, song_id: str, key: Key | None) -> Song:
        song = self.songs.get(song_id)
        return self.songs.update(song, self.songs.state(song).fix_key(key))

    def render(self, song_id: str, req: RenderRequest, extra: tuple[str, ...] = ()) -> tuple[Song, Render]:
        song = self.songs.get(song_id)
        grid = self.songs.state(song).grid()
        return song, self.renderer.render(Path(song.folder), Path(song.source), self.songs.stems(song), grid, req, extra)

    def clips(self, song_id: str, req: ClipRequest) -> ClipSet:
        """A print render's files cut to song beats [startBeat, endBeat), for DRAG with SEND = LOOP."""
        song = self.songs.get(song_id)
        render = self.renderer.load(Path(song.folder), req.render_id)
        if render.method != "print":
            raise bad_request(f"Render {render.id} is a warp render: its files are the source, not at the tempo",
                              "Ask for the clips of a print render.")
        unknown = [s for s in req.stems if s not in self.songs.stems(song)]
        if unknown:
            raise bad_request(f"The song has no {', '.join(unknown)} stem", "Ask for the song's own stems.")
        if len(set(req.stems)) != len(req.stems):
            raise bad_request("A stem is asked for twice", "Ask for each stem once.")
        rng = BeatRange(start_beat=req.start_beat, end_beat=req.end_beat)
        made = self.clipper.cut(Path(song.folder), render, self.renderer.folder(Path(song.folder), render.id), rng,
                                list(req.stems))
        return ClipSet(render_id=render.id, start_beat=rng.start_beat, end_beat=rng.end_beat, beats=made.beats,
                       bpm=render.bpm, files=[StemFile(stem=s, file=made.files[s]) for s in req.stems])

    def send(self, song_id: str, req: SendRequest) -> SendResult:
        song = self.songs.get(song_id)
        if req.tempo == "song" and abs(round(req.bpm, 2) - song.analysis.bpm) > 0.005:
            raise bad_request(f"TEMPO SONG sends at the song's {song.analysis.bpm:.2f} BPM, not {req.bpm:.2f}",
                              f"Send bpm {song.analysis.bpm:.2f}.")
        if req.range is not None:
            check_length(req.range)
        try:
            live = self.bridge.live_raw()
        except BridgeDown as down:
            raise down.engine_error() from None
        render_req = RenderRequest.model_validate(req.model_dump(include=set(RenderRequest.model_fields)))
        song, render = self.render(song_id, render_req, (MIX,) if req.full_mix else ())
        folder = self.renderer.folder(Path(song.folder), render.id)
        mix = str(folder / f"{MIX}.wav") if req.full_mix else None
        clips = None
        if req.range is not None:  # SEND = LOOP: the range cut out of every file the send takes
            names = [f.stem for f in render.files] + ([MIX] if req.full_mix else [])
            clips = self.clipper.cut(Path(song.folder), render, folder, req.range, names)
        bridge_plan, start = send_plan(song, render, req, live, mix, clips)
        try:
            done = self.bridge.apply(bridge_plan)
        except BridgeDown as down:
            raise down.engine_error() from None
        return SendResult(start_beat=start, **done)

    def peaks(self, song_id: str, stem: str, points: int, render_id: str | None = None) -> list[float]:
        if not 1 <= points <= MAX_POINTS:
            raise bad_request(f"points must lie in 1..{MAX_POINTS}")
        song = self.songs.get(song_id)
        stems = self.songs.stems(song)
        if stem not in stems:
            raise not_found(f"Stem {stem} of {song.title}")
        if render_id:
            if not render_id.isalnum():
                raise bad_request("Bad renderId")
            folder = self.renderer.folder(Path(song.folder), render_id)
            path, cache = folder / f"{stem}.wav", folder / f"peaks-{stem}-{points}.json"
        else:
            path, cache = stems[stem], Path(song.folder) / "peaks" / f"{stem}-{points}.json"
        if not path.exists():
            raise not_found(f"Render {render_id} of {stem}")
        saved = read_json(cache)
        if isinstance(saved, list) and len(saved) == points:
            return saved
        data, _ = audio.read(path)
        peaks = audio.peaks(data, points)
        write_json(cache, peaks)
        return peaks


def bridge_port() -> int | None:
    """STEMISTA_BRIDGE_PORT, else 9881; with the fake provider only STEMISTA_BRIDGE_PORT (a fake Live), never the
    real bridge's port, so a test run on a Mac with Live open never reaches Live."""
    if os.environ.get("STEMISTA_BRIDGE_PORT"):
        return int(os.environ["STEMISTA_BRIDGE_PORT"])
    return None if os.environ.get("STEMISTA_PROVIDER") == "fake" else BRIDGE_PORT


def build_engine(paths: Paths | None = None) -> Engine:
    paths = paths or default_paths()
    port = bridge_port()
    bridge = BridgeClient(port=port) if port is not None else BridgeClient(port=None, libraries=lambda: [])
    return Engine(paths=paths, provider=make_provider(), bridge=bridge)
