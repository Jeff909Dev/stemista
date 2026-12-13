"""An apply that fails halfway: it stops at the track that failed, takes that track out again,
keeps the whole tracks before it, ends its undo step, and answers ok false with its error and the
counts of what it did. Never half a track left behind without the error saying so."""
import unittest

from fake_live import Folder, bridge, client, fail_at, live, names, track, undo_calls


class FailureTest(Folder):
    def stem(self, name, start=16):
        path = self.wav("{}.wav".format(name.split(" ")[0].lower()), 64, 124.0)
        return {"name": name, "color": "#ff8fd0", "file": path, "muted": False, "startBeat": start, "lengthBeats": 64.0,
                "warp": "pin", "markers": None}

    def plan(self, tempo=None):
        return {"target": "arrangement", "tempo": tempo, "atSelected": True, "sceneName": None,
                "tracks": [self.stem("VOCALS · Song"), self.stem("DRUMS · Song"), self.stem("FULL MIX · Song")],
                "locators": [{"beat": 16, "name": "Song · bar 1"}]}

    def send(self, plan_tempo=None, **nth):
        with live(tempo=124.0, tracks=[track("Drums"), track("Keys")], selected=0) as c, bridge(c) as b, client(b.listening_port) as cl:
            fail_at(c, **nth)
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": self.plan(tempo=plan_tempo)})
            after = c.look()
            c.set._on_write = None
            again = cl.ask({"id": 2, "cmd": "apply", "plan": dict(self.plan(), tracks=[self.stem("BASS · Song")], locators=[])})
            return reply, after, list(c.main.trace), again

    def test_a_clip_live_refuses_stops_the_apply_and_its_track_goes_again(self):
        reply, after, trace, again = self.send(clip=2)
        self.assertEqual(reply, {"id": 1, "ok": False, "tracks": 1, "clips": 1, "locators": 0, "unwarped": 0,
                                 "error": "DRUMS · Song: Live refused it; its track was taken out again"})
        self.assertEqual([t[0] for t in after["tracks"]], ["Drums", "VOCALS · Song", "Keys"])
        self.assertEqual(after["tracks"][1][3], [("vocals", 16.0, 80.0)])
        self.assertEqual(after["cues"], [])  # it stopped before the locators
        self.assertEqual(undo_calls(trace), ["begin_undo_step", "end_undo_step"] * 2)
        self.assertTrue(again["ok"])  # the bridge takes the next apply

    def test_a_track_live_refuses_to_make_stops_the_apply_with_nothing_to_take_back(self):
        reply, after, _, _ = self.send(track=3)
        self.assertEqual(reply["error"], "FULL MIX · Song: Live refused it; no track was made")
        self.assertEqual((reply["tracks"], reply["clips"]), (2, 2))
        self.assertEqual([t[0] for t in after["tracks"]], ["Drums", "VOCALS · Song", "DRUMS · Song", "Keys"])

    def test_a_half_track_live_will_not_delete_is_named_in_the_error(self):
        reply, after, _, _ = self.send(clip=2, delete_track=1)
        self.assertEqual(reply["error"], "DRUMS · Song: Live refused it; its half-made track 3 could not be taken out: Live refused it")
        self.assertEqual((reply["ok"], reply["tracks"]), (False, 1))
        self.assertEqual([t[0] for t in after["tracks"]], ["Drums", "VOCALS · Song", "DRUMS · Song", "Keys"])
        self.assertEqual(after["tracks"][2][3], [])  # the half track the error names, without its clip

    def test_a_tempo_live_refuses_stops_the_apply_before_any_track(self):
        reply, after, trace, _ = self.send(plan_tempo=126.0, tempo=1)
        self.assertEqual(reply, {"id": 1, "ok": False, "tracks": 0, "clips": 0, "locators": 0, "unwarped": 0,
                                 "error": "tempo 126: Live refused it"})
        self.assertEqual([t[0] for t in after["tracks"]], ["Drums", "Keys"])
        self.assertEqual(undo_calls(trace)[:2], ["begin_undo_step", "end_undo_step"])

    def test_a_file_that_goes_missing_after_the_check_fails_its_track(self):
        import os
        plan = self.plan()
        with live(tracks=[track("Drums")]) as c, bridge(c) as b, client(b.listening_port) as cl:
            # The bridge checks every file before it writes; this one goes between that check and Live opening it.
            gone = plan["tracks"][1]["file"]
            c.set._on_write = lambda kind: kind == "track" and len(c.set._tracks) == 2 and os.remove(gone)
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": plan})
            after = c.look(names)
        self.assertEqual(reply["error"], "DRUMS · Song: cannot open {}; its track was taken out again".format(gone))
        self.assertEqual(after, ["Drums", "VOCALS · Song"])


if __name__ == "__main__":
    unittest.main()
