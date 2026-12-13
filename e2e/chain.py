"""The engine and the bridge, end to end, on the fake Live: no window, no network, never Live's 9881.

The real engine (fake provider: a synthesized song, real grid, key, render and send) runs as a
process on an ephemeral port; the real StemistaBridge runs on the bridge tests' fake Live, also on
an ephemeral port. The script queues a link, waits for the song, renders it at the set's tempo in
the set's key, sends it to the Arrangement and to the Session, and checks what the set holds.

    uv run --directory engine python ../e2e/chain.py
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "plugin" / "bridge" / "tests"))
sys.path.insert(0, str(ROOT / "plugin" / "bridge"))

import fake_live  # noqa: E402

KEY_SHIFT = json.loads((ROOT / "shared" / "golden" / "key-shift.json").read_text())
failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(("PASS " if ok else "FAIL ") + name + (f": {detail}" if detail else ""))
    if not ok:
        failures.append(name)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def shift(source: dict, target: dict) -> int:
    """The golden rule (shared/golden/key-shift.json), checked against its cases first."""
    def rule(s, t):
        tr = t["root"] if s["mode"] == t["mode"] else t["root"] + (3 if s["mode"] == "major" else 9)
        d = (tr - s["root"]) % 12
        return d - 12 if d > 5 else d
    assert all(rule(c["input"]["source"], c["input"]["target"]) == c["output"] for c in KEY_SHIFT["cases"])
    return rule(source, target)


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        loop = fake_live.write_wav(os.path.join(tmp, "drum loop.wav"), 32, bpm=122.0)
        set_ = dict(tempo=122.0, scale=(9, "Minor", True), selected=1, cues=[(0.0, "Intro")],
                    tracks=[fake_live.track("Drums", clips=[(loop, 0, "drum loop")]), fake_live.track("Keys"), fake_live.track("Pads")])
        with fake_live.live(**set_) as c, fake_live.bridge(c) as b:
            port = free_port()
            env = dict(os.environ, STEMISTA_PROVIDER="fake", STEMISTA_HOME=os.path.join(tmp, "home"),
                       STEMISTA_PORT=str(port), STEMISTA_BRIDGE_PORT=str(b.listening_port))
            log = open(os.path.join(tmp, "engine.log"), "w")
            engine = subprocess.Popen([sys.executable, "-m", "stemista_engine"], env=env, stdout=log, stderr=subprocess.STDOUT)
            try:
                return run(f"http://127.0.0.1:{port}", c, tmp)
            finally:
                engine.terminate()
                engine.wait(10)
                if failures:
                    print(open(os.path.join(tmp, "engine.log")).read()[-3000:])


def run(url: str, c, tmp: str) -> int:
    http = httpx.Client(base_url=url, timeout=120)
    for _ in range(100):
        try:
            if http.get("/health").status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.2)
    health = http.get("/health").json()
    check("engine answers /health", health.get("ok") is True)
    check("bridge connected through the engine", health["bridge"]["status"] == "connected", json.dumps(health["bridge"]))

    live = http.get("/live").json()
    check("Live's tempo and Scale reach the engine", live["tempo"] == 122.0 and live["key"] == {"root": 9, "mode": "minor"}, json.dumps(live))

    jobs = http.post("/jobs", json={"text": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "layout": 4, "quality": "fast"}).json()["jobs"]
    job_id = jobs[0]["id"]
    t0 = time.time()
    while time.time() - t0 < 180:
        job = next(j for j in http.get("/jobs").json()["jobs"] if j["id"] == job_id)
        if job["state"] in ("ready", "failed", "canceled"):
            break
        time.sleep(0.5)
    check("job reaches ready", job["state"] == "ready", f"{job['state']} {job.get('error')} in {time.time() - t0:.1f} s")
    if job["state"] != "ready":
        return 1

    song = http.get(f"/songs/{job['songId']}").json()
    a = song["analysis"]
    check("song has 4 stems", [s["stem"] for s in song["stems"]] == ["vocals", "drums", "bass", "other"])
    print(f"     analysis: {a['bpm']} BPM, drift ±{a['driftBpm']}, {a['bars']} bars, preBars {a['preBars']}, key {a['key']['camelot']} {a['key']['confidence']}")

    n = shift(a["key"]["key"], live["key"])
    req = {"bpm": 122.0, "shift": n, "method": "print", "formant": True, "pitchDrums": False, "stems": ["vocals", "drums", "bass", "other"]}
    render = http.post(f"/songs/{song['id']}/render", json=req).json()
    gc = render["gridCheck"]
    check("render is whole bars", render["beats"] % 4 == 0 and render["firstBeat"] % 4 == 0, f"beats {render['beats']}, firstBeat {render['firstBeat']}")
    check("render locked to the grid (≤ 2 ms)", gc["maxLockedMs"] <= 2.0, f"max locked {gc['maxLockedMs']} ms, unlocked worst bar {gc['bar']}: {gc['unlockedMs']}")
    check("render files exist", all(Path(os.path.expanduser(f["file"])).exists() for f in render["files"]))
    again = http.post(f"/songs/{song['id']}/render", json=req).json()
    check("render is cached", again["id"] == render["id"])

    send = {**req, "target": "arrangement", "start": "bar1", "tempo": "live", "atSelected": True, "fullMix": True, "locators": True}
    t1 = time.time()
    res = http.post(f"/songs/{song['id']}/send", json=send)
    check("send to Arrangement answers 200", res.status_code == 200, res.text[:300])
    result = res.json()
    print(f"     send: {result} in {time.time() - t1:.1f} s")
    check("5 tracks, 5 clips, none unwarped", result.get("tracks") == 5 and result.get("clips") == 5 and result.get("unwarped") == 0)

    snap = c.look()
    names = [t[0] for t in snap["tracks"]]
    check("tracks inserted after the selected one, in lane order",
          names[:2] == ["Drums", "Keys"] and names[-1] == "Pads" and [x.split(" · ")[0] for x in names[2:7]] == ["VOCALS", "DRUMS", "BASS", "OTHER", "FULL MIX"], str(names))
    full_mix = snap["tracks"][6]
    check("FULL MIX muted", full_mix[1] is True)
    start = result["startBeat"]
    clips = [t[3][0] for t in snap["tracks"][2:7]]
    file_start = start + render["firstBeat"]  # startBeat is where song bar 1 lands; the file begins preBars earlier
    check("every clip at the file's start beat with the render's length",
          all(abs(cl[1] - file_start) < 1e-6 and abs((cl[2] - cl[1]) - render["beats"]) < 1e-4 for cl in clips), f"song bar 1 at {start}, clips {clips}")
    check("song bar 1 on a Live bar line", ((start - render["firstBeat"]) % 4) == 0, f"start {start}, firstBeat {render['firstBeat']}")

    def warp(song_):
        out = []
        for t in song_.tracks[2:7]:
            clip = t.arrangement_clips[0]
            seconds = clip.sample_length / float(clip.sample_rate)
            out.append((clip.warping, seconds, [(m.beat_time, m.sample_time) for m in clip.warp_markers]))
        return out
    warps = c.look(warp)
    seconds_per_beat = 60.0 / 122.0

    def file_end_beat(seconds, ms):
        """Where the file's last sample sits in beats: the last marker at or before it, then that segment's tempo
        (the hidden marker past the last real one carries it)."""
        (b0, s0), (b1, s1) = ms[-2], ms[-1]
        return b0 + (seconds - s0) * (b1 - b0) / (s1 - s0)
    pinned = all(w and abs(file_end_beat(sec, ms) - render["beats"]) < 1e-3 for w, sec, ms in warps)
    straight = all(all(abs(s_ - b_ * seconds_per_beat) < 1e-3 for b_, s_ in ms) for _, _, ms in warps)
    check("every clip warped, the file's end exactly at the render's length in beats", pinned,
          str([(round(file_end_beat(sec, ms), 4), len(ms)) for _, sec, ms in warps]))
    check("warp markers on a straight line at 122 BPM", straight)
    check("locators every 16 bars", len(snap["cues"]) > 1, str(snap["cues"][:4]))

    send2 = {**req, "method": "warp", "target": "session", "start": "bar1", "tempo": "live", "atSelected": False, "fullMix": False, "locators": False}
    res2 = http.post(f"/songs/{song['id']}/send", json=send2)
    check("send to Session with warp markers answers 200", res2.status_code == 200, res2.text[:300])
    snap2 = c.look()
    check("a new scene holds the 4 stems", len(snap2["scenes"]) == len(snap["scenes"]) + 1 and len(snap2["tracks"]) == len(snap["tracks"]) + 4, f"scenes {snap2['scenes']}")

    # SEND = LOOP: song bars 5-8 only, as DRAG's files and as a send after the set's last clip
    rng = {"startBeat": 16.0, "endBeat": 32.0}
    loop_frames = round(16 * 60 / 122.0 * 48000)
    cut = http.post(f"/songs/{song['id']}/clips", json={"renderId": render["id"], **rng, "stems": req["stems"]})
    check("clips answers 200", cut.status_code == 200, cut.text[:300])
    cut_files = [f["file"] for f in cut.json().get("files", [])]
    check("each clip holds the loop's 16 beats in whole samples",
          len(cut_files) == 4 and all(fake_live.wav_length(f) == (loop_frames, 48000) for f in cut_files),
          str([fake_live.wav_length(f) for f in cut_files]))
    last_end = max(cl[2] for t in snap2["tracks"] for cl in t[3])
    send3 = {**req, "range": rng, "target": "arrangement", "start": "afterLast", "tempo": "live", "atSelected": False, "fullMix": False, "locators": True}
    res3 = http.post(f"/songs/{song['id']}/send", json=send3)
    check("send of a loop to the Arrangement answers 200", res3.status_code == 200, res3.text[:300])
    start3 = res3.json().get("startBeat", -1.0)
    snap3 = c.look()
    added = snap3["tracks"][len(snap2["tracks"]):]
    check("the loop starts on the bar line after the set's last clip", start3 % 4 == 0 and last_end - 1e-3 <= start3 < last_end + 4,
          f"last clip ends at {last_end}, the loop starts at {start3}")
    check("every loop clip at the start beat, 16 beats long",
          len(added) == 4 and all(len(t[3]) == 1 and abs(t[3][0][1] - start3) < 1e-6 and abs(t[3][0][2] - t[3][0][1] - 16.0) < 1e-4 for t in added),
          str([t[3] for t in added]))
    check("the loop's clips play the clips route's files", c.look(lambda s_: [t.arrangement_clips[0].file_path for t in s_.tracks[-4:]]) == cut_files)
    check("one locator at the loop, named after its bars", (start3, "Bars 5-8") in snap3["cues"], str(snap3["cues"]))
    loop_warps = c.look(lambda s_: [(cl.warping, cl.sample_length / float(cl.sample_rate), [(m.beat_time, m.sample_time) for m in cl.warp_markers])
                                    for cl in (t.arrangement_clips[0] for t in s_.tracks[-4:])])
    check("every loop clip warped, the file's end pinned at 16 beats",
          all(w and abs(file_end_beat(sec, ms) - 16.0) < 1e-3 for w, sec, ms in loop_warps))

    send4 = {**req, "method": "warp", "range": rng, "target": "session", "start": "bar1", "tempo": "live", "atSelected": False, "fullMix": False, "locators": False}
    res4 = http.post(f"/songs/{song['id']}/send", json=send4)
    check("send of a warped loop to the Session answers 200", res4.status_code == 200, res4.text[:300])
    scene_name = f"{song['title']} · Bars 5-8"

    def slots(s_):
        i = [sc.name for sc in s_.scenes].index(scene_name)
        return [(cl.looping, cl.loop_start, cl.loop_end) for cl in (t.clip_slots[i].clip for t in s_.tracks[-4:])]
    try:
        looped = c.look(slots)
    except ValueError:
        looped = []
    check("a new scene named after the loop, each slot looping its 16 beats",
          len(looped) == 4 and all(on and abs(a) < 1e-6 and abs(b - 16.0) < 1e-6 for on, a, b in looped), str(looped))

    print(f"\n{'ALL PASS' if not failures else str(len(failures)) + ' FAILED: ' + ', '.join(failures)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
