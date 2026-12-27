"""Every route of shared/engine-api.ts through FastAPI's TestClient, with the fake provider and a fake bridge."""
import json
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from fake_bridge import FakeBridge
from stemista_engine import audio
from stemista_engine.bridge import BridgeClient
from stemista_engine.engine import Engine
from stemista_engine.jobs import JobQueue
from stemista_engine.models import (BridgePlan, ClipSet, Health, Job, LiveState, Render, SendResult, Settings, Song,
                                    STEM_COLORS)
from stemista_engine.paths import Paths
from stemista_engine.providers.fake import FakeProvider
from stemista_engine.render import Renderer
from stemista_engine.server import create_app

A_MINOR = "https://www.youtube.com/watch?v=k09m_groove"


def make_paths(root: Path) -> Paths:
    return Paths(home=root, support=root / "Library" / "Application Support" / "Stemista",
                 logs=root / "Library" / "Logs" / "Stemista")


class Running:
    def __init__(self, root: Path, bridge: FakeBridge | None, bars: int = 12, delay: float = 0.0):
        self.paths = make_paths(root)
        lib = root / "Live User Library"
        (lib / "Remote Scripts" / "StemistaBridge").mkdir(parents=True, exist_ok=True)
        port = bridge.port if bridge else None
        self.engine = Engine(paths=self.paths, provider=FakeProvider(bars=bars, delay=delay),
                             bridge=BridgeClient(port=port, libraries=lambda: [lib], timeout=5.0), renderer=Renderer())
        self.client = TestClient(create_app(self.engine))
        self.client.__enter__()

    def wait(self, timeout=120):
        assert self.engine.jobs.wait_idle(timeout)

    def close(self):
        self.client.__exit__(None, None, None)


@pytest.fixture
def bridge():
    fake = FakeBridge()
    yield fake
    fake.stop()


@pytest.fixture
def api(tmp_path, bridge, render_tool):
    running = Running(tmp_path, bridge)
    yield running
    running.close()


@pytest.fixture(scope="module")
def song_api(tmp_path_factory, render_tool):
    """One engine with one ready fake song (A minor), shared by the read-only song tests."""
    fake = FakeBridge()
    running = Running(tmp_path_factory.mktemp("song-api"), fake)
    r = running.client.post("/jobs", json={"text": A_MINOR, "layout": 4, "quality": "fast"})
    assert r.status_code == 200, r.text
    running.wait()
    running.bridge = fake
    yield running
    running.close()
    fake.stop()


def the_song(api) -> dict:
    songs = api.client.get("/songs").json()["songs"]
    assert len(songs) == 1
    return songs[0]


# -- health, live, settings --------------------------------------------------------------------------------------

def test_health(api):
    r = api.client.get("/health")
    assert r.status_code == 200
    h = Health.model_validate(r.json())
    assert h.ok and h.models.ready and h.models.missing == []
    assert h.bridge.status == "connected" and h.bridge.version == "0.1.0" and h.bridge.live == "12.3.2"


def test_only_this_machine_names_the_engine(api):
    """A web page that rebinds its own domain to 127.0.0.1 still sends that domain as Host: refused."""
    assert api.client.get("/health", headers={"host": "127.0.0.1:9882"}).status_code == 200
    assert api.client.get("/health", headers={"host": "localhost:9882"}).status_code == 200
    for host in ("attacker.example", "attacker.example:9882", "127.0.0.1.attacker.example"):
        assert api.client.get("/health", headers={"host": host}).status_code == 400, host
    assert api.client.post("/jobs", headers={"host": "attacker.example"},
                           json={"text": A_MINOR, "layout": 4, "quality": "fast"}).status_code == 400
    assert api.client.get("/jobs").json()["jobs"] == []


def test_health_without_live(tmp_path, render_tool):
    running = Running(tmp_path, None)
    try:
        h = running.client.get("/health").json()
        assert h["bridge"]["status"] == "missing" and h["bridge"]["fix"]
        live = running.client.get("/live").json()
        assert LiveState.model_validate(live).connected is False and live["key"] is None
    finally:
        running.close()


def test_live(api):
    live = api.client.get("/live").json()
    assert live == {"connected": True, "tempo": 124.0, "sig": [4, 4], "playing": False, "songTime": 37.5,
                    "key": {"root": 0, "mode": "minor"}, "scaleMode": True, "lastClipEnd": 61.25}


def test_settings(api):
    s = api.client.get("/settings").json()
    assert s == {"layout": 4, "quality": "fast", "stemsFolder": "~/Music/Stemista"}
    r = api.client.put("/settings", json={"layout": 6, "quality": "best", "stemsFolder": "~/Music/Stems Test"})
    assert r.status_code == 200 and Settings.model_validate(r.json()).layout == 6
    assert api.client.get("/settings").json()["stemsFolder"] == "~/Music/Stems Test"
    assert (api.paths.home / "Music" / "Stems Test").is_dir()
    bad = api.client.put("/settings", json={"layout": 4, "quality": "fast", "stemsFolder": "relative/folder"})
    assert bad.status_code == 400 and set(bad.json()) == {"error", "fix"}
    invalid = api.client.put("/settings", json={"layout": 5, "quality": "fast", "stemsFolder": "~/x"})
    assert invalid.status_code == 400 and "layout" in invalid.json()["error"]


def test_settings_take_the_windows_spelling_of_the_home_folder(api):
    """The Windows UI shows and sends STEMS FOLDER as ~\\Music\\Stemista."""
    r = api.client.put("/settings", json={"layout": 4, "quality": "fast", "stemsFolder": "~\\Music\\Stems Win"})
    assert r.status_code == 200 and r.json()["stemsFolder"] == "~\\Music\\Stems Win"
    assert (api.paths.home / "Music" / "Stems Win").is_dir()
    assert api.paths.expand("~\\Music\\Stems Win") == api.paths.home / "Music" / "Stems Win"


# -- jobs --------------------------------------------------------------------------------------------------------

def test_jobs_parse_dedupe_run_and_become_songs(api):
    text = (f"{A_MINOR}\nhttps://youtu.be/k02m_second junk www.youtube.com/watch?v=k09m_groove "
            "https://example.com/watch?v=abcdefghijk")
    r = api.client.post("/jobs", json={"text": text, "layout": 4, "quality": "fast"})
    jobs = [Job.model_validate(j) for j in r.json()["jobs"]]
    assert [j.url for j in jobs] == [A_MINOR, "https://www.youtube.com/watch?v=k02m_second"]
    assert all(j.state in ("queued", "downloading", "separating", "analyzing", "ready") for j in jobs)
    api.wait()
    listed = api.client.get("/jobs").json()["jobs"]
    assert [j["url"] for j in listed] == [jobs[0].url, jobs[1].url]  # one paste: in its order
    assert all(j["state"] == "ready" and j["progress"] == 1.0 and j["position"] is None and j["songId"]
               for j in listed)
    assert listed[0]["title"].startswith("Fake Groove k09m_groove")
    songs = api.client.get("/songs").json()["songs"]
    assert {s["id"] for s in songs} == {j["songId"] for j in listed}


def test_the_newest_paste_comes_first_and_each_keeps_its_order_after_a_restart(api):
    api.engine.jobs.stop()
    for text in ("https://youtu.be/k01m_first1 https://youtu.be/k02m_first2", "https://youtu.be/k03m_secnd1 https://youtu.be/k04m_secnd2"):
        api.client.post("/jobs", json={"text": text, "layout": 4, "quality": "fast"})
    order = ["k03m_secnd1", "k04m_secnd2", "k01m_first1", "k02m_first2"]
    assert [j.url[-11:] for j in api.engine.jobs.list()] == order
    assert [j.position for j in api.engine.jobs.list()] == [3, 4, 1, 2]
    assert [j.url[-11:] for j in JobQueue(api.paths, api.engine.pipeline).list()] == order
    # jobs.json from 0.2.0 says no paste: each job is its own, newest first as it was.
    saved = json.loads(api.paths.jobs.read_text())
    for row in saved["jobs"]:
        del row["paste"]
    api.paths.jobs.write_text(json.dumps(saved))
    assert [j.url[-11:] for j in JobQueue(api.paths, api.engine.pipeline).list()] == ["k04m_secnd2", "k03m_secnd1", "k02m_first2", "k01m_first1"]


def test_no_links_is_a_400(api):
    r = api.client.post("/jobs", json={"text": "hello https://vimeo.com/123", "layout": 4, "quality": "fast"})
    assert r.status_code == 400 and "No YouTube links" in r.json()["error"] and r.json()["fix"]


def test_a_playlist_expands_to_its_videos(api):
    r = api.client.post("/jobs", json={"text": "https://www.youtube.com/playlist?list=PLfake1234567",
                                       "layout": 4, "quality": "fast"})
    jobs = r.json()["jobs"]
    assert len(jobs) == 3 and all(j["title"].startswith("Fake Playlist Track") for j in jobs)
    assert r.json()["leftOut"] == 0
    api.engine.jobs.stop()


def test_a_long_playlist_adds_its_first_50_and_says_how_many_stay_out(api):
    r = api.client.post("/jobs", json={"text": "https://www.youtube.com/playlist?list=PLlong_00120",
                                       "layout": 4, "quality": "fast"})
    api.engine.jobs.stop()
    jobs = r.json()["jobs"]
    assert (len(jobs), r.json()["leftOut"]) == (50, 70)
    assert [jobs[0]["title"], jobs[49]["title"]] == ["Fake Playlist Track 1", "Fake Playlist Track 50"]


def test_failures_say_why_and_retry_requeues(api):
    r = api.client.post("/jobs", json={"text": "https://youtu.be/privatevid1 https://youtu.be/agelimit123",
                                       "layout": 4, "quality": "fast"})
    ids = [j["id"] for j in r.json()["jobs"]]
    api.wait()
    jobs = {j["id"]: j for j in api.client.get("/jobs").json()["jobs"]}
    assert jobs[ids[0]]["state"] == "failed" and "private" in jobs[ids[0]]["error"]
    assert jobs[ids[1]]["state"] == "failed" and "age-restricted" in jobs[ids[1]]["error"]
    again = api.client.post(f"/jobs/{ids[0]}/retry")
    assert again.status_code == 200 and again.json()["state"] in ("queued", "downloading", "failed")
    api.wait()
    assert api.client.get("/jobs").json()["jobs"][1]["state"] == "failed"
    assert api.client.post("/jobs/nope/retry").status_code == 404
    assert not list((api.paths.home / "Music" / "Stemista").glob("*")) if (api.paths.home / "Music" / "Stemista").exists() else True


def test_retry_of_a_ready_job_is_a_409(api):
    job = api.client.post("/jobs", json={"text": A_MINOR, "layout": 4, "quality": "fast"}).json()["jobs"][0]
    api.wait()
    r = api.client.post(f"/jobs/{job['id']}/retry")
    assert r.status_code == 409 and r.json()["error"]


def test_positions_cancel_a_running_job_and_clear_done(tmp_path, bridge, render_tool):
    running = Running(tmp_path, bridge, delay=1.5)
    try:
        c = running.client
        jobs = c.post("/jobs", json={"text": "https://youtu.be/k01m_first1 https://youtu.be/k02m_second "
                                             "https://youtu.be/k03m_third1", "layout": 4, "quality": "fast"}).json()["jobs"]
        deadline = time.monotonic() + 10
        while c.get("/jobs").json()["jobs"][0]["state"] == "queued" and time.monotonic() < deadline:
            time.sleep(0.02)
        listed = {j["id"]: j for j in c.get("/jobs").json()["jobs"]}
        first, second, third = (listed[j["id"]] for j in jobs)
        assert first["state"] == "downloading" and first["position"] is None
        assert (second["position"], third["position"]) == (1, 2)
        assert 0 <= first["progress"] <= 1
        # cancel the queued one, then the running one
        assert c.delete(f"/jobs/{second['id']}").json() == {"ok": True}
        assert c.get("/jobs").json()["jobs"][-1]["position"] == 1
        assert c.delete(f"/jobs/{first['id']}").json() == {"ok": True}
        assert c.delete("/jobs/nope").status_code == 404
        running.wait()
        listed = c.get("/jobs").json()["jobs"]
        assert [j["id"] for j in listed] == [third["id"]] and listed[0]["state"] == "ready"
        titles = [s["title"] for s in c.get("/songs").json()["songs"]]
        assert len(titles) == 1 and "k03m_third1" in titles[0]  # the canceled job left no song and no folder
        folders = list((running.paths.home / "Music" / "Stemista").iterdir())
        assert len(folders) == 1 and not list(running.paths.work.glob("*"))
        assert c.post("/jobs/clear-done").json() == {"jobs": []}
    finally:
        running.close()


def test_restart_requeues_a_running_job_once(tmp_path, bridge, render_tool):
    paths = make_paths(tmp_path)
    base = {"title": None, "progress": 0.4, "position": None, "error": None, "songId": None, "layout": 4,
            "quality": "fast", "createdAt": "2026-12-12T10:00:00.000Z"}
    saved = {"queue": ["queuedjob"], "jobs": [
        {"job": {**base, "id": "runningjob", "url": "https://www.youtube.com/watch?v=k05m_runner", "state": "separating"},
         "seq": 1, "attempts": 0},
        {"job": {**base, "id": "twicejob", "url": "https://www.youtube.com/watch?v=k06m_twicer", "state": "analyzing"},
         "seq": 2, "attempts": 1},
        {"job": {**base, "id": "queuedjob", "url": "https://www.youtube.com/watch?v=k07m_queued", "state": "queued",
                 "progress": 0.0}, "seq": 3, "attempts": 0},
        {"job": {**base, "id": "donejob", "url": "https://www.youtube.com/watch?v=k08m_doneee", "state": "failed",
                 "error": "boom", "progress": 0.0}, "seq": 4, "attempts": 0},
    ]}
    paths.support.mkdir(parents=True)
    paths.jobs.write_text(json.dumps(saved), encoding="utf-8")
    running = Running(tmp_path, bridge)
    try:
        running.wait()
        jobs = {j["id"]: j for j in running.client.get("/jobs").json()["jobs"]}
        assert jobs["runningjob"]["state"] == "ready"  # requeued at the front and run again
        assert jobs["queuedjob"]["state"] == "ready"
        assert jobs["twicejob"]["state"] == "failed" and "stopped twice" in jobs["twicejob"]["error"]
        assert jobs["donejob"]["state"] == "failed" and jobs["donejob"]["error"] == "boom"
    finally:
        running.close()
    # the state survives another restart as it was
    again = Running(tmp_path, bridge)
    try:
        assert {j["id"]: j["state"] for j in again.client.get("/jobs").json()["jobs"]} == {
            "runningjob": "ready", "twicejob": "failed", "queuedjob": "ready", "donejob": "failed"}
    finally:
        again.close()


# -- songs -------------------------------------------------------------------------------------------------------

def test_song_and_its_analysis(song_api):
    song = Song.model_validate(the_song(song_api))
    assert song_api.client.get(f"/songs/{song.id}").json() == the_song(song_api)
    a = song.analysis
    assert a.bpm == pytest.approx(123.6, abs=0.05) and 0.2 <= a.drift_bpm <= 0.5
    assert a.pre_bars == 1 and a.bars == 14 and a.first_downbeat_sec > 0.9 and a.grid_confidence == 1.0
    assert a.key.detected.model_dump() == {"root": 9, "mode": "minor"} and a.key.camelot == "8A"
    assert [s.stem for s in song.stems] == ["vocals", "drums", "bass", "other"]
    frames = {audio.info(s.file)[0] for s in song.stems} | {audio.info(song.source)[0]}
    assert len(frames) == 1  # every stem as long as the source
    assert song.sample_rate == 48000 and Path(song.folder).parent == song_api.paths.home / "Music" / "Stemista"
    assert song_api.client.get("/songs/nope").status_code == 404


def test_grid_fixes_and_back(song_api):
    song = the_song(song_api)
    c = song_api.client
    halved = c.patch(f"/songs/{song['id']}/grid", json={"op": "halve"}).json()
    assert halved["analysis"]["bpm"] == pytest.approx(61.8, abs=0.05)
    back = c.patch(f"/songs/{song['id']}/grid", json={"op": "double"}).json()
    assert back["analysis"] == song["analysis"]
    earlier = c.patch(f"/songs/{song['id']}/grid", json={"op": "downbeatEarlier"}).json()["analysis"]
    assert earlier["firstDownbeatSec"] < song["analysis"]["firstDownbeatSec"]
    assert c.patch(f"/songs/{song['id']}/grid", json={"op": "downbeatLater"}).json()["analysis"] == song["analysis"]
    assert c.patch(f"/songs/{song['id']}/grid", json={"op": "triple"}).status_code == 400


def test_key_override_and_clear(song_api):
    song = the_song(song_api)
    c = song_api.client
    over = c.patch(f"/songs/{song['id']}/key", json={"key": {"root": 0, "mode": "major"}}).json()["analysis"]["key"]
    assert over["key"] == {"root": 0, "mode": "major"} and over["override"] == over["key"] and over["camelot"] == "8B"
    assert over["detected"] == song["analysis"]["key"]["detected"]
    cleared = c.patch(f"/songs/{song['id']}/key", json={"key": None}).json()["analysis"]["key"]
    assert cleared == song["analysis"]["key"]


def test_render_print_and_its_grid_check(song_api):
    song = the_song(song_api)
    req = {"bpm": 124.0, "shift": 3, "method": "print", "formant": True, "pitchDrums": False,
           "stems": ["vocals", "drums", "bass", "other"]}
    r = song_api.client.post(f"/songs/{song['id']}/render", json=req)
    assert r.status_code == 200, r.text
    render = Render.model_validate(r.json())
    assert render.bpm == 124.0 and render.first_beat == -4.0 and render.beats == 4.0 * (1 + 14)  # whole bars
    assert [f.stem for f in render.files] == req["stems"] and render.warp_markers is None
    for f in render.files:
        frames, sr, ch = audio.info(f.file)
        assert (sr, ch) == (48000, 2) and frames == round(render.beats * 60 / 124.0 * sr)
    gc = render.grid_check
    assert 1 <= gc.bar <= 14 and len(gc.unlocked_ms) == 4 and len(gc.locked_ms) == 4
    assert max(abs(v) for v in gc.unlocked_ms) > 5.0  # the drift a constant grid leaves
    assert gc.max_locked_ms < 1.5  # the render's kicks on the grid
    again = song_api.client.post(f"/songs/{song['id']}/render", json=req).json()
    assert again == r.json()
    bad = song_api.client.post(f"/songs/{song['id']}/render", json={**req, "stems": ["piano"]})
    assert bad.status_code == 400
    assert song_api.client.post(f"/songs/{song['id']}/render", json={**req, "shift": 7}).status_code == 400


def test_render_warp(song_api):
    song = the_song(song_api)
    r = song_api.client.post(f"/songs/{song['id']}/render", json={
        "bpm": 124.0, "shift": 0, "method": "warp", "formant": False, "pitchDrums": False, "stems": ["vocals"]}).json()
    render = Render.model_validate(r)
    assert render.method == "warp" and render.first_beat == -4.0
    markers = render.warp_markers
    assert markers[0][0] == 0.0 and markers[0][1] >= 0.0
    assert all(b[0] > a[0] and b[1] > a[1] for a, b in zip(markers, markers[1:]))
    frames, sr, _ = audio.info(render.files[0].file)
    assert markers[-1][1] <= frames / sr and render.beats > markers[-1][0] and render.beats % 4 == 0


def test_peaks(song_api):
    song = the_song(song_api)
    r = song_api.client.get(f"/songs/{song['id']}/peaks", params={"stem": "drums", "points": 512}).json()
    assert len(r["peaks"]) == 512 and 0 < max(r["peaks"]) <= 1 and min(r["peaks"]) >= 0
    assert song_api.client.get(f"/songs/{song['id']}/peaks", params={"stem": "piano"}).status_code == 404
    assert song_api.client.get(f"/songs/{song['id']}/peaks", params={"stem": "kazoo"}).status_code == 400
    render = song_api.client.post(f"/songs/{song['id']}/render", json={
        "bpm": 124.0, "shift": 0, "method": "print", "formant": False, "pitchDrums": False,
        "stems": ["drums"]}).json()
    rp = song_api.client.get(f"/songs/{song['id']}/peaks",
                             params={"stem": "drums", "points": 256, "renderId": render["id"]}).json()
    assert len(rp["peaks"]) == 256


# -- send --------------------------------------------------------------------------------------------------------

def send_req(**over):
    return {"bpm": 124.0, "shift": 3, "method": "print", "formant": True, "pitchDrums": False,
            "stems": ["vocals", "drums", "bass"], "target": "arrangement", "start": "afterLast", "tempo": "live",
            "atSelected": True, "fullMix": True, "locators": True, **over}


def test_send_builds_the_plan(song_api):
    song = the_song(song_api)
    fake = song_api.bridge
    r = song_api.client.post(f"/songs/{song['id']}/send", json=send_req())
    assert r.status_code == 200, r.text
    result = SendResult.model_validate(r.json())
    plan = BridgePlan.model_validate(fake.plans[-1])
    # lastClipEnd 61.25 -> the next bar line, 64; the clips start a pre-bar earlier, at 60
    assert result.start_beat == 64.0
    assert (result.tracks, result.clips, result.locators) == (4, 4, 1)
    assert plan.target == "arrangement" and plan.tempo is None and plan.at_selected is True
    title = song["title"]
    assert [t.name for t in plan.tracks] == [f"VOCALS · {title}", f"DRUMS · {title}", f"BASS · {title}",
                                             f"FULL MIX · {title}"]
    assert [t.color for t in plan.tracks[:3]] == [STEM_COLORS["vocals"], STEM_COLORS["drums"], STEM_COLORS["bass"]]
    assert [t.muted for t in plan.tracks] == [False, False, False, True]
    assert all(t.start_beat == 60.0 and t.length_beats == 60.0 and t.warp == "pin" and t.markers is None
               for t in plan.tracks)
    assert all(Path(t.file).exists() for t in plan.tracks)
    assert [(l.beat, l.name) for l in plan.locators] == [(64.0, f"{title} · 1")]  # 14 bars: one every 16


def test_send_start_beats(song_api):
    song = the_song(song_api)
    fake = song_api.bridge
    c = song_api.client
    r = c.post(f"/songs/{song['id']}/send", json=send_req(start="playhead", fullMix=False, locators=False)).json()
    assert r["startBeat"] == 36.0  # the playhead at 37.5, down to its bar
    assert BridgePlan.model_validate(fake.plans[-1]).tracks[0].start_beat == 32.0
    r = c.post(f"/songs/{song['id']}/send", json=send_req(start="bar1", fullMix=False)).json()
    assert r["startBeat"] == 4.0  # bar 1 would put the pickup bar before Live's beat 0: one bar later
    fake.live["lastClipEnd"] = 0.0
    assert c.post(f"/songs/{song['id']}/send", json=send_req(start="afterLast")).json()["startBeat"] == 4.0
    fake.live["lastClipEnd"] = 61.25


def test_send_song_tempo_and_session(song_api):
    song = the_song(song_api)
    fake = song_api.bridge
    bpm = song["analysis"]["bpm"]
    c = song_api.client
    wrong = c.post(f"/songs/{song['id']}/send", json=send_req(tempo="song"))
    assert wrong.status_code == 400 and f"{bpm:.2f}" in wrong.json()["fix"]
    ok = c.post(f"/songs/{song['id']}/send", json=send_req(tempo="song", bpm=bpm, method="warp"))
    assert ok.status_code == 200, ok.text
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert plan.tempo == bpm and all(t.warp == "markers" and len(t.markers) > 10 for t in plan.tracks)
    session = c.post(f"/songs/{song['id']}/send", json=send_req(target="session")).json()
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert session["startBeat"] == 0.0 and plan.target == "session" and plan.scene_name == song["title"]
    assert plan.locators == []


def test_send_without_live_is_a_503(song_api):
    song = the_song(song_api)
    port = song_api.engine.bridge.port
    song_api.engine.bridge.port = None
    try:
        r = song_api.client.post(f"/songs/{song['id']}/send", json=send_req())
        assert r.status_code == 503 and r.json()["fix"]
    finally:
        song_api.engine.bridge.port = port


def test_send_refused_by_live_is_a_409(song_api):
    song = the_song(song_api)
    song_api.bridge.refuse["apply"] = {"error": "busy", "tracks": 0, "clips": 0, "locators": 0, "unwarped": 0}
    try:
        r = song_api.client.post(f"/songs/{song['id']}/send", json=send_req())
        assert r.status_code == 409 and "busy" in r.json()["error"]
    finally:
        del song_api.bridge.refuse["apply"]


# -- SEND = LOOP: clips and a ranged send -----------------------------------------------------------------------

RENDER = {"bpm": 124.0, "shift": 3, "method": "print", "formant": True, "pitchDrums": False,
          "stems": ["vocals", "drums", "bass", "other"]}


def test_clips_cut_a_print_render(song_api):
    song = the_song(song_api)
    c = song_api.client
    render = c.post(f"/songs/{song['id']}/render", json=RENDER).json()
    ask = {"renderId": render["id"], "startBeat": 16.0, "endBeat": 32.0, "stems": ["bass", "drums", "vocals"]}
    r = c.post(f"/songs/{song['id']}/clips", json=ask)
    assert r.status_code == 200, r.text
    clip = ClipSet.model_validate(r.json())
    assert (clip.render_id, clip.start_beat, clip.end_beat, clip.beats, clip.bpm) == (render["id"], 16.0, 32.0, 16.0, 124.0)
    assert [f.stem for f in clip.files] == ["bass", "drums", "vocals"]  # the request's order
    folder = Path(song["folder"]) / "clips" / f"{render['id']}-16-32"
    per_beat = 60.0 / 124.0 * 48000
    first = round((16.0 - render["firstBeat"]) * per_beat)
    for f in clip.files:
        assert f.file == str(folder / f"{f.stem}.wav")
        data, sr = audio.read(f.file)
        whole, _ = audio.read(next(x["file"] for x in render["files"] if x["stem"] == f.stem))
        assert sr == 48000 and len(data) == round(16 * per_beat) == 371613
        assert np.array_equal(data, whole[first:first + len(data)])  # whole samples of the render, no fades
    stamps = [Path(f.file).stat().st_mtime_ns for f in clip.files]
    t0 = time.perf_counter()
    again = c.post(f"/songs/{song['id']}/clips", json=ask)
    assert again.json() == r.json() and time.perf_counter() - t0 < 0.5
    assert [Path(f.file).stat().st_mtime_ns for f in clip.files] == stamps  # answered from the cache


def test_clips_errors(song_api):
    song = the_song(song_api)
    c = song_api.client
    render = c.post(f"/songs/{song['id']}/render", json=RENDER).json()
    ask = {"renderId": render["id"], "startBeat": 16.0, "endBeat": 32.0, "stems": ["drums"]}

    def clips(song_id=song["id"], **over):
        r = c.post(f"/songs/{song_id}/clips", json={**ask, **over})
        if r.status_code == 200:
            return 200, None
        assert set(r.json()) <= {"error", "fix"}
        return r.status_code, r.json()["error"]

    assert clips("nope")[0] == 404
    assert clips(renderId="0123456789ab") == (404, "Render 0123456789ab not found")
    assert clips(renderId="../renders")[0] == 400
    warp = c.post(f"/songs/{song['id']}/render", json={**RENDER, "method": "warp", "shift": 0}).json()
    status, error = clips(renderId=warp["id"])
    assert status == 400 and "warp" in error
    assert clips(startBeat=-4.5)[0] == 400 and clips(endBeat=56.5)[0] == 400  # the render holds beats -4 to 56
    assert clips(startBeat=-4.0, endBeat=56.0)[0] == 200
    assert clips(endBeat=16.5)[0] == 400 and "one beat" in clips(endBeat=16.5)[1]
    assert clips(stems=["piano"]) == (400, "The song has no piano stem")
    assert clips(stems=["kazoo"])[0] == 400 and clips(stems=[])[0] == 400
    assert clips(stems=["drums", "drums"])[0] == 400
    drums_only = c.post(f"/songs/{song['id']}/render", json={**RENDER, "bpm": 126.0, "stems": ["drums"]}).json()
    status, error = clips(renderId=drums_only["id"], stems=["drums", "vocals"])
    assert status == 404 and "vocals" in error


def test_send_a_range_to_the_arrangement(song_api):
    song = the_song(song_api)
    fake = song_api.bridge
    c = song_api.client
    r = c.post(f"/songs/{song['id']}/send", json=send_req(range={"startBeat": 16.0, "endBeat": 32.0}))
    assert r.status_code == 200, r.text
    result = SendResult.model_validate(r.json())
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert result.start_beat == 64.0  # lastClipEnd 61.25 up to its bar: song beat 16 lands there, no pickup bar
    assert [t.name.split(" · ")[0] for t in plan.tracks] == ["VOCALS", "DRUMS", "BASS", "FULL MIX"]
    assert all(t.start_beat == 64.0 and t.length_beats == 16.0 and t.warp == "pin" and t.markers is None
               for t in plan.tracks)
    render_id = Path(plan.tracks[0].file).parent.name.split("-")[0]
    folder = Path(song["folder"]) / "clips" / f"{render_id}-16-32"
    assert [t.file for t in plan.tracks] == [str(folder / f"{s}.wav") for s in ("vocals", "drums", "bass", "mix")]
    assert all(audio.info(t.file)[0] == round(16 * 60 / 124.0 * 48000) for t in plan.tracks)
    assert [(loc.beat, loc.name) for loc in plan.locators] == [(64.0, "Bars 5-8")]
    r = c.post(f"/songs/{song['id']}/send", json=send_req(start="bar1", range={"startBeat": 17.0, "endBeat": 32.0}))
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert r.json()["startBeat"] == 0.0 and plan.tracks[0].start_beat == 0.0  # the whole song would start at 4
    assert plan.tracks[0].length_beats == 15.0 and [(loc.beat, loc.name) for loc in plan.locators] == [(0.0, "5.2-9.1")]


def test_send_a_warp_range_to_the_session_and_the_arrangement(song_api):
    song = the_song(song_api)
    fake = song_api.bridge
    c = song_api.client
    rng = {"startBeat": 16.0, "endBeat": 32.0}
    r = c.post(f"/songs/{song['id']}/send", json=send_req(method="warp", target="session", range=rng))
    assert r.status_code == 200, r.text
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert r.json()["startBeat"] == 0.0 and plan.scene_name == f"{song['title']} · Bars 5-8" and plan.locators == []
    for t in plan.tracks:
        m = t.markers
        assert t.warp == "markers" and t.length_beats == 16.0 and len(m) == 17
        assert m[0][0] == 0.0 and 0.0 <= m[0][1] < 1 / 48000 and m[-1][0] == 16.0
        assert all(b[0] > a[0] and b[1] > a[1] for a, b in zip(m, m[1:]))
        frames, sr, _ = audio.info(t.file)
        assert m[-1][1] <= frames / sr and frames / sr - m[-1][1] < 1 / sr
        assert m[-1][1] == pytest.approx(16 * 60 / song["analysis"]["bpm"], rel=0.01)  # the source's own tempo
    r = c.post(f"/songs/{song['id']}/send", json=send_req(method="warp", start="playhead", range=rng))
    plan = BridgePlan.model_validate(fake.plans[-1])
    assert r.json()["startBeat"] == 36.0 and all(t.start_beat == 36.0 for t in plan.tracks)


def test_a_bad_range_is_refused_before_live_hears_of_it(song_api):
    song = the_song(song_api)
    sent = len(song_api.bridge.plans)
    for rng in ({"startBeat": 16.0, "endBeat": 16.5}, {"startBeat": -8.0, "endBeat": 16.0},
                {"startBeat": 16.0, "endBeat": 400.0}):
        r = song_api.client.post(f"/songs/{song['id']}/send", json=send_req(range=rng))
        assert r.status_code == 400 and r.json()["fix"]
    assert len(song_api.bridge.plans) == sent
    r = song_api.client.post(f"/songs/{song['id']}/send", json=send_req(range=None))
    assert r.status_code == 200 and r.json()["startBeat"] == 64.0  # null: the whole song


@pytest.mark.parametrize("bpm", [120.0, 128.0])
def test_grid_check_reads_the_heard_attack_at_a_bigger_stretch(song_api, bpm):
    # The fake song (123.6 BPM) at 120 read 2.25 ms LOCKED when the measure followed the stretcher's pre-echo: a
    # stretched kick's first 20 dB arrive 2-3 ms early while the kick itself stays on the line.
    song = the_song(song_api)
    r = song_api.client.post(f"/songs/{song['id']}/render", json={
        "bpm": bpm, "shift": 0, "method": "print", "formant": False, "pitchDrums": False, "stems": ["drums"]}).json()
    assert r["gridCheck"]["maxLockedMs"] < 1.5
    assert max(abs(v) for v in r["gridCheck"]["lockedMs"]) < 1.5
