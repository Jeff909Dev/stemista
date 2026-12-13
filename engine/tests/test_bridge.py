"""The bridge client against a fake StemistaBridge on an ephemeral port, and the send plan."""
import socket

import pytest

from fake_bridge import FakeBridge
from stemista_engine.bridge import BridgeClient, BridgeRefused, live_key
from stemista_engine.models import BridgeLive, BridgePlan, BridgeTrack, Key


@pytest.fixture
def bridge():
    fake = FakeBridge()
    yield fake
    fake.stop()


def client(port, libraries=()):
    return BridgeClient(port=port, libraries=lambda: list(libraries), timeout=3.0)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_connected(bridge):
    h = client(bridge.port).health()
    assert h.dump() == {"status": "connected", "version": "0.1.0", "live": "12.3.2", "fix": None}
    assert bridge.requests[-1]["cmd"] == "hello" and "id" in bridge.requests[-1]


def test_not_installed_or_missing(tmp_path):
    port = free_port()
    h = client(port).health()
    assert h.status == "notInstalled" and "installer" in h.fix
    (tmp_path / "Remote Scripts" / "StemistaBridge").mkdir(parents=True)
    h = client(port, [tmp_path]).health()
    assert h.status == "missing" and "Control Surface" in h.fix
    assert client(port, [tmp_path]).live().connected is False


def test_old_bridge_another_program_or_another_script_are_incompatible():
    for fake in (FakeBridge(version="0.0.9"), FakeBridge(garbage=True), FakeBridge(name="OtherBridge")):
        try:
            assert client(fake.port).health().status == "incompatible"
        finally:
            fake.stop()


def test_live_too_busy_is_missing_with_a_fix(bridge):
    bridge.hold.add("hello")
    h = BridgeClient(port=bridge.port, libraries=lambda: [], timeout=0.3).health()
    assert h.status == "missing" and h.fix


def test_live_state_and_its_key(bridge):
    live = client(bridge.port).live()
    assert live.dump() == {"connected": True, "tempo": 124.0, "sig": [4, 4], "playing": False, "songTime": 37.5,
                           "key": {"root": 0, "mode": "minor"}, "scaleMode": True, "lastClipEnd": 61.25}


@pytest.mark.parametrize("name,mode", [("Major", "major"), ("Lydian", "major"), ("Mixolydian", "major"),
                                       ("Minor", "minor"), ("Aeolian", "minor"), ("Dorian", "minor"),
                                       ("Phrygian", "minor"), ("Locrian", "minor"), ("Harmonic Minor", "minor"),
                                       ("Melodic Minor", "minor"), ("Whole Tone", None), ("Minor Blues", None)])
def test_scale_names(name, mode):
    live = BridgeLive(tempo=120, sig=(4, 4), playing=False, song_time=0, root_note=14, scale_name=name,
                      scale_mode=True, last_clip_end=0)
    assert live_key(live) == (Key(root=2, mode=mode) if mode else None)
    assert live_key(live.model_copy(update={"scale_mode": False})) is None


def test_apply_and_a_refusal_with_its_counts(bridge):
    plan = BridgePlan(target="arrangement", tempo=None, at_selected=False, locators=[], scene_name=None,
                      tracks=[BridgeTrack(name="VOCALS · X", color="#ff8fd0", file="/tmp/v.wav", muted=False,
                                          start_beat=0, length_beats=16, warp="pin", markers=None)])
    assert client(bridge.port).apply(plan) == {"tracks": 1, "clips": 1, "locators": 0, "unwarped": 0}
    assert bridge.plans[-1] == plan.dump()
    bridge.refuse["apply"] = {"error": "DRUMS · X: no file; its track was taken out again", "tracks": 1, "clips": 1,
                              "locators": 0, "unwarped": 0}
    with pytest.raises(BridgeRefused) as refused:
        client(bridge.port).apply(plan)
    assert refused.value.status == 409 and "made 1 of 1 tracks" in refused.value.message
    bridge.refuse["apply"] = {"error": "busy", "tracks": 0, "clips": 0, "locators": 0, "unwarped": 0}
    with pytest.raises(BridgeRefused) as busy:
        client(bridge.port).apply(plan)
    assert "another send" in busy.value.fix


def test_no_port_means_no_bridge():
    assert BridgeClient(port=None, libraries=lambda: []).health().status == "missing"
