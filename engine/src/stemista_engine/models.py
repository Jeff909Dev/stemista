"""The engine's wire types. shared/engine-api.ts is the source of truth; this file mirrors it by hand.

JSON is camelCase, Python attributes are snake_case. shared/golden/engine/<Type>.json holds one example of each
type, validated by tests/test_examples.py.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

StemId = Literal["vocals", "drums", "bass", "piano", "guitar", "other"]
Layout = Literal[4, 6]
Quality = Literal["fast", "best"]
Mode = Literal["major", "minor"]
JobState = Literal["queued", "downloading", "separating", "analyzing", "ready", "failed", "canceled"]
Method = Literal["print", "warp"]

STEM_IDS: tuple[str, ...] = ("vocals", "drums", "bass", "piano", "guitar", "other")
LAYOUTS: dict[int, tuple[str, ...]] = {
    4: ("vocals", "drums", "bass", "other"),
    6: ("vocals", "drums", "bass", "piano", "guitar", "other"),
}
STEM_COLORS: dict[str, str] = {
    "vocals": "#ff8fd0",
    "drums": "#ff6b81",
    "bass": "#8b93ff",
    "piano": "#93c5fd",
    "guitar": "#b8f05a",
    "other": "#d8b4fe",
}
PITCHED_STEMS: tuple[str, ...] = ("vocals", "bass", "piano", "guitar", "other")


class Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    def dump(self) -> dict:
        return self.model_dump(mode="json", by_alias=True)


class Key(Model):
    root: int = Field(ge=0, le=11)  # C = 0 ... B = 11
    mode: Mode


class ModelsHealth(Model):
    ready: bool
    missing: list[str]


class BridgeHealth(Model):
    status: Literal["connected", "missing", "notInstalled", "incompatible"]
    version: str | None
    live: str | None
    fix: str | None


class Health(Model):
    ok: Literal[True]
    version: str
    models: ModelsHealth
    bridge: BridgeHealth


class LiveState(Model):
    connected: bool
    tempo: float | None
    sig: tuple[int, int] | None
    playing: bool
    song_time: float | None
    key: Key | None
    scale_mode: bool
    last_clip_end: float | None


class Settings(Model):
    layout: Layout
    quality: Quality
    stems_folder: str


class JobsRequest(Model):
    text: str
    layout: Layout
    quality: Quality


class JobDetail(Model):
    """A sub-step with its own progress, such as a model download: the row shows it while it lasts."""
    label: str
    progress: float = Field(ge=0, le=1)


class Job(Model):
    id: str
    url: str
    title: str | None
    state: JobState
    progress: float = Field(ge=0, le=1)
    position: int | None
    error: str | None
    song_id: str | None
    layout: Layout
    quality: Quality
    created_at: str
    detail: JobDetail | None = None


class JobsPage(Model):
    jobs: list[Job]


class JobsAdded(JobsPage):
    left_out: int


class TempoPoint(Model):
    bar: int
    bpm: float


class KeyVote(Model):
    stem: StemId
    key: Key
    strength: float


class KeyAlternative(Model):
    key: Key
    strength: float


class KeyResult(Model):
    key: Key
    detected: Key
    camelot: str
    strength: float
    confidence: Literal["high", "medium", "low"]
    alternative: KeyAlternative | None
    votes: list[KeyVote]
    chroma: list[float] = Field(min_length=12, max_length=12)
    override: Key | None


class Analysis(Model):
    bpm: float
    beats_per_bar: Literal[4]
    beats: list[float]
    downbeats: list[float]
    first_downbeat_sec: float
    pre_bars: int = Field(ge=0)
    bars: int = Field(ge=0)
    tempo_curve: list[TempoPoint]
    drift_bpm: float
    grid_confidence: float = Field(ge=0, le=1)
    free_bars: list[tuple[int, int]] = Field(default_factory=list)  # [from, to], from 1, where no drum holds the grid
    key: KeyResult


class StemFile(Model):
    stem: StemId
    file: str


class Song(Model):
    id: str
    title: str
    url: str
    duration_sec: float
    sample_rate: int
    layout: Layout
    quality: Quality
    folder: str
    source: str
    stems: list[StemFile]
    analysis: Analysis
    split_sec: float
    created_at: str


class SongsPage(Model):
    songs: list[Song]


class GridFix(Model):
    op: Literal["halve", "double", "downbeatEarlier", "downbeatLater"]


class KeyFix(Model):
    key: Key | None


class RenderRequest(Model):
    bpm: float = Field(gt=20, lt=400)
    shift: int = Field(ge=-6, le=6)
    method: Method
    formant: bool
    pitch_drums: bool
    stems: list[StemId] = Field(min_length=1)


class GridCheck(Model):
    bar: int
    unlocked_ms: list[float]
    locked_ms: list[float]
    max_locked_ms: float


class Render(Model):
    id: str
    bpm: float
    shift: int
    method: Method
    first_beat: float
    beats: float
    files: list[StemFile]
    warp_markers: list[tuple[float, float]] | None
    grid_check: GridCheck


class BeatRange(Model):
    """Song beats [startBeat, endBeat), on the song's beat grid (beat 0 is the song's bar 1)."""
    start_beat: float
    end_beat: float


class ClipRequest(Model):
    """Song beats cut out of render `renderId`'s files, one WAV per stem (BeatRange & {renderId, stems})."""
    render_id: str
    start_beat: float
    end_beat: float
    stems: list[StemId] = Field(min_length=1)


class ClipSet(Model):
    """The WAVs of a ClipRequest, in its stems' order; beats = endBeat - startBeat."""
    render_id: str
    start_beat: float
    end_beat: float
    beats: float
    bpm: float
    files: list[StemFile]


class SendRequest(RenderRequest):
    range: BeatRange | None = None  # null (or left out by an older UI): the whole song
    target: Literal["arrangement", "session"]
    start: Literal["afterLast", "bar1", "playhead"]
    tempo: Literal["live", "song"]
    at_selected: bool
    full_mix: bool
    locators: bool


class SendResult(Model):
    tracks: int
    clips: int
    locators: int
    unwarped: int
    start_beat: float


class PeaksReply(Model):
    peaks: list[float]


class OkReply(Model):
    ok: Literal[True]


# --- StemistaBridge --------------------------------------------------------------------------------------------


class BridgeLive(Model):
    tempo: float
    sig: tuple[int, int]
    playing: bool
    song_time: float
    root_note: int
    scale_name: str
    scale_mode: bool
    last_clip_end: float


class BridgeTrack(Model):
    name: str
    color: str = Field(pattern=r"^#[0-9a-f]{6}$")
    file: str
    muted: bool
    start_beat: float
    length_beats: float
    warp: Literal["pin", "markers"]
    markers: list[tuple[float, float]] | None


class BridgeLocator(Model):
    beat: float
    name: str


class BridgePlan(Model):
    target: Literal["arrangement", "session"]
    tempo: float | None
    at_selected: bool
    tracks: list[BridgeTrack]
    locators: list[BridgeLocator]
    scene_name: str | None


# The examples in shared/golden/engine/, by file name.
EXAMPLES: dict[str, type[Model]] = {
    "Health": Health,
    "LiveState": LiveState,
    "Settings": Settings,
    "Job": Job,
    "Song": Song,
    "Analysis": Analysis,
    "KeyResult": KeyResult,
    "Render": Render,
    "GridCheck": GridCheck,
    "SendResult": SendResult,
    "ClipRequest": ClipRequest,
    "ClipSet": ClipSet,
    "BridgePlan": BridgePlan,
    "BridgeLive": BridgeLive,
}
