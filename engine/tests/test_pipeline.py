"""Stems as long as the source and sample-aligned with it, the worker's beat peaks, yt-dlp's errors, and (when the
models are on disk: STEMISTA_MODELS=engine/e2e/out/models) the real separator and tracker on a synthesized song."""
import os
from pathlib import Path

import numpy as np
import pytest

from stemista_engine import audio
from stemista_engine.links import Link
from stemista_engine.pipeline import fit_stems, lag
from stemista_engine.providers.base import Control
from stemista_engine.providers.real import BEAT_CHECKPOINT, MODEL_FILES, RealProvider, _yt_error
from stemista_engine.synth import SR, fake_song
from stemista_engine.worker import BEAT_FPS, DEMUCS, peaks

E2E_MODELS = Path(__file__).resolve().parents[1] / "e2e" / "out" / "models"


@pytest.fixture(scope="module")
def song():
    return fake_song(bars=8, seed=3)


def write_stems(folder: Path, parts: dict, offset: int = 0, sr: int = SR) -> dict:
    paths = {}
    for name, data in parts.items():
        if offset > 0:
            data = np.concatenate([np.zeros((offset, 2), np.float32), data])
        elif offset < 0:
            data = data[-offset:]
        if sr != SR:
            import soxr
            data = soxr.resample(data, SR, sr, quality="VHQ").astype(np.float32)
        paths[name] = folder / f"{name}.wav"
        audio.write(paths[name], data, sr)
    return paths


@pytest.mark.parametrize("offset", [0, 37, -12])
def test_fit_stems_finds_and_removes_an_offset(tmp_path, song, offset):
    source = tmp_path / "source.wav"
    audio.write(source, song.mix, SR)
    parts = song.stems(4)
    paths = write_stems(tmp_path, parts, offset)
    assert fit_stems(source, paths) == offset
    src = audio.read(source)[0]
    total = np.sum([audio.read(p)[0] for p in paths.values()], axis=0)
    assert len(total) == len(src) and lag(src, total, SR) == 0
    inner = slice(abs(offset) + 10, len(src) - abs(offset) - 10)
    assert np.abs(total[inner] - src[inner]).max() < 1e-4


def test_fit_stems_brings_44k_stems_back_to_the_source_rate_and_length(tmp_path, song):
    source = tmp_path / "source.wav"
    audio.write(source, song.mix, SR)
    paths = write_stems(tmp_path, song.stems(4), 0, sr=44100)
    assert fit_stems(source, paths) == 0
    assert {audio.info(p)[:2] for p in paths.values()} == {(len(song.mix), SR)}


def test_beat_peaks_have_sub_frame_precision():
    frames = np.arange(1000)
    true = [101.3, 226.7, 351.5]
    logits = np.full(1000, -5.0)
    for t in true:
        logits = np.maximum(logits, 4.0 - 0.8 * (frames - t) ** 2)
    got = peaks(logits)
    assert np.allclose(np.array(got) * BEAT_FPS, true, atol=0.05)


def test_youtube_errors_are_clear():
    assert _yt_error("ERROR: [youtube] x: Private video. Sign in if you've been granted access").message == \
        "This video is private"
    assert "age-restricted" in _yt_error("ERROR: Sign in to confirm your age. This video may be inappropriate").message
    assert _yt_error("ERROR: [youtube] x: Video unavailable").message == "This video is unavailable"
    assert _yt_error("ERROR: Join this channel to get access to members-only content").message.endswith("members only")
    weird = _yt_error("ERROR: something new")
    assert weird.status == 502 and weird.fix


def test_a_playlist_that_fails_is_never_called_a_video():
    """What YouTube answers through yt-dlp for a wrong or private playlist, a mix, and an id it does not take."""
    said = "ERROR: [youtube:tab] PLx: YouTube said: "
    gone = _yt_error(said + "The playlist does not exist.", "playlist")
    assert (gone.message, gone.status) == ("This playlist is private or does not exist", 422)
    assert "public or unlisted" in gone.fix
    mix = _yt_error(said + "This playlist type is unviewable.", "playlist")
    assert "mix" in mix.message and mix.status == 422
    bad = _yt_error("ERROR: [youtube:tab] PLx: Unable to download API page: HTTP Error 400: Bad Request (caused by "
                    "<HTTPError 400: Bad Request>)", "playlist")
    assert bad.message == "This playlist is private or does not exist"
    offline = _yt_error("ERROR: [youtube:tab] PLx: Unable to download API page: <urlopen error [Errno 8] nodename nor "
                        "servname provided, or not known>", "playlist")
    assert "no connection" in offline.message and offline.status == 503
    assert "video" not in (gone.message + gone.fix + bad.message + bad.fix)


@pytest.mark.parametrize("total, count, taken, left", [(3, 3, 3, 0), (50, 50, 50, 0), (51, 1781, 50, 1731), (51, None, 50, 1)])
def test_a_playlist_gives_its_first_videos_and_what_it_left_out(monkeypatch, total, count, taken, left):
    asked = {}

    class Ydl:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def extract_info(self, url, download):
            return {"playlist_count": count, "entries": ({"id": f"video{i:06d}", "title": f"Song {i}"} for i in range(total))}

    provider = RealProvider()
    monkeypatch.setattr(provider, "_ydl", lambda extra: asked.update(extra) or Ydl())
    videos, left_out = provider.expand(Link("playlist", "PLabcdefghij1234"), 50)
    assert (len(videos), left_out) == (taken, left)
    assert videos[0] == ("https://www.youtube.com/watch?v=video000000", "Song 0")
    assert asked["playlistend"] == 51  # never the whole of a channel's uploads


def test_models_health_names_what_the_first_job_downloads(tmp_path):
    p = RealProvider(models=tmp_path)
    h = p.models(4, "best")
    # BEST is one BS-RoFormer SW pass (6 stems, MVSEP Multisong SDR vocals 11.30, drums 14.11, bass 14.62), no Demucs
    assert not h.ready and h.missing == ["BS-Roformer-SW.ckpt", BEAT_CHECKPOINT]
    assert p.models(6, "best").missing == ["BS-Roformer-SW.ckpt", BEAT_CHECKPOINT]
    sep = tmp_path / "separator"
    sep.mkdir()
    for f in MODEL_FILES[DEMUCS[("fast", 4)]]:
        (sep / f).write_bytes(b"x")
    (tmp_path / BEAT_CHECKPOINT).write_bytes(b"x")
    assert p.models(4, "fast").ready


def models_dir() -> Path | None:
    d = Path(os.environ.get("STEMISTA_TEST_MODELS", E2E_MODELS))
    ok = (d / BEAT_CHECKPOINT).exists() and all((d / "separator" / f).exists() for f in MODEL_FILES["htdemucs.yaml"])
    return d if ok else None


needs_models = pytest.mark.skipif(models_dir() is None, reason="separation and beat models not on disk")


@pytest.mark.models
@needs_models
def test_real_separation_keeps_the_alignment(tmp_path, song):
    source = tmp_path / "source.wav"
    audio.write(source, song.mix, SR)
    stems = RealProvider(models=models_dir()).separate(source, tmp_path, tmp_path / "stems", 4, "fast", Control())
    assert sorted(stems) == ["bass", "drums", "other", "vocals"]
    src = audio.read(source)[0]
    total = np.sum([audio.fit_length(audio.read(p)[0], len(src)) for p in stems.values()], axis=0)
    assert lag(src, total, SR) == 0  # before any correction: the separator's own output lines up
    assert abs(audio.info(stems["drums"])[0] - len(src)) <= 2


@pytest.mark.models
@needs_models
def test_real_beat_tracker_on_a_synthesized_groove(tmp_path):
    s = fake_song(bars=16, seed=5)
    source = tmp_path / "source.wav"
    audio.write(source, s.mix, SR)
    tracked = RealProvider(models=models_dir()).beats(source, tmp_path, Control())
    got = np.array(tracked.beats)
    errors = np.array([np.min(np.abs(got - t)) for t in s.beats[s.first:-1]])
    assert np.mean(errors < 0.025) > 0.95
    assert np.median(errors) < 0.010  # sub-frame peaks: well inside Beat This!'s 20 ms frames


def test_worker_progress_spans_stages_and_a_model_download_is_not_separation_progress(capsys):
    from stemista_engine import worker
    worker.PROGRESS.__init__()
    worker.PROGRESS.begin(0, 2, 1)
    download = worker._Bar(total=1000, unit="iB")
    download.update(1000)  # a model file arriving
    for _ in worker._Bar(range(4)):  # the separation's own bar
        pass
    worker.PROGRESS.begin(1, 2, 2)  # Demucs: two shifts, two bars
    for _ in worker._Bar(range(2)):
        pass
    import json as _json
    messages = [_json.loads(line) for line in capsys.readouterr().out.splitlines()]
    values = [m["progress"] for m in messages if "progress" in m]  # the download goes to the job's detail instead
    assert values == sorted(values) and values[0] == 0.125 and values[-1] == 0.75
    assert any("detail" in m for m in messages)


def test_the_residual_is_shared_out_so_the_stems_sum_to_the_source(tmp_path, song):
    source = tmp_path / "source.wav"
    audio.write(source, song.mix, SR)
    parts = {k: (0.97 * v).astype(np.float32) for k, v in song.stems(4).items()}  # a separator that loses 3 %
    paths = write_stems(tmp_path, parts)
    fit_stems(source, paths, residual=True)
    got = {k: audio.read(p)[0] for k, p in paths.items()}
    assert np.abs(sum(got.values()) - audio.read(source)[0]).max() < 1e-5
    assert np.allclose(got["drums"], parts["drums"]) and np.allclose(got["bass"], parts["bass"])  # untouched
    # The lost 3 % of the vocal comes back to VOCALS, not to OTHER: what OTHER gains is not the vocal.
    lost_vocal = song.stems(4)["vocals"] - parts["vocals"]
    gained_vocals, gained_other = got["vocals"] - parts["vocals"], got["other"] - parts["other"]
    vocal_in_other = float(np.dot(gained_other.ravel(), lost_vocal.ravel()) / np.dot(lost_vocal.ravel(), lost_vocal.ravel()))
    vocal_in_vocals = float(np.dot(gained_vocals.ravel(), lost_vocal.ravel()) / np.dot(lost_vocal.ravel(), lost_vocal.ravel()))
    assert vocal_in_vocals > 0.8 and vocal_in_other < 0.2


def test_a_split_that_would_add_vocal_bleed_is_left_out(tmp_path, song, monkeypatch):
    from stemista_engine import pipeline
    monkeypatch.setattr(pipeline, "RESIDUAL_GUARD_DB", -1.0)  # any rise is too much
    source = tmp_path / "source.wav"
    audio.write(source, song.mix, SR)
    parts = {k: (0.97 * v).astype(np.float32) for k, v in song.stems(4).items()}
    paths = write_stems(tmp_path, parts)
    fit_stems(source, paths, residual=True)
    for k, p in paths.items():
        assert np.allclose(audio.read(p)[0], parts[k], atol=1e-7)  # the separator's stems, as they came


def test_best_folds_guitar_and_piano_into_other_for_four_stems():
    """BS-RoFormer SW always gives 6 stems; the 4-stem layout sums guitar, piano and other into OTHER, so the stems
    still sum to what the model heard."""
    import numpy as np

    from stemista_engine.worker import fold_layout

    six = {k: np.full((4, 2), v, dtype=np.float32) for k, v in
           {"vocals": 1, "drums": 2, "bass": 3, "guitar": 4, "piano": 5, "other": 6}.items()}
    four = fold_layout(six, 4)
    assert list(four) == ["vocals", "drums", "bass", "other"]
    assert float(four["other"][0, 0]) == 15.0
    assert list(fold_layout(six, 6)) == ["vocals", "drums", "bass", "piano", "guitar", "other"]
