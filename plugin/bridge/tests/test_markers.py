"""warp "markers": the original stem with one warp marker per beat of the song, in place of Live's
own, read back from clip.warp_markers, the clip on its start and ending at lengthBeats. A stem off
the grid is worse than no stem, so what Live will not take fails the track, which goes again."""
import math
import unittest
from unittest import mock

from fake_live import Clip, Folder, StemistaBridge, bridge, client, live, names, track, undo_calls, write_seconds

SOURCE_BPM = 123.6  # the song's average, with a drift of +-0.5 BPM over 16 bars


def drifting_beats(count, first=0.0):
    """Beat k's time in a hand-played source: 123.6 BPM drifting +-0.5 over 64 beats."""
    times, t = [], first
    for k in range(count):
        times.append(t)
        t += 60.0 / (SOURCE_BPM + 0.5 * math.sin(2 * math.pi * k / 64.0))
    return times


class MarkersCase(Folder):
    def source(self, name, beats=96, first=0.0, tail=0.25):
        """A source stem whose beat 0 is `first` seconds in, and markers [[k, t_k]] for its beats:
        (file, markers, lengthBeats, the file's seconds)."""
        times = drifting_beats(beats + 1, first)
        seconds = times[-1] + tail
        path = write_seconds("{}/{}.wav".format(self.dir, name), seconds)
        markers = [[float(k), t] for k, t in enumerate(times)]
        last = times[-1] - times[-2]
        return path, markers, beats + tail / last, seconds

    def stem(self, name="BASS · Song", start=16, markers=None, **source):
        path, planned, length, _ = self.source(name.split(" ")[0].lower(), **source)
        return {"name": name, "color": "#8b93ff", "file": path, "muted": False, "startBeat": start, "lengthBeats": length,
                "warp": "markers", "markers": planned if markers is None else markers}

    def plan(self, tracks, target="arrangement"):
        return {"target": target, "tempo": None, "atSelected": False, "tracks": tracks, "locators": [],
                "sceneName": "Song" if target == "session" else None}

    def send(self, tracks, tempo=124.0, target="arrangement", **set_up):
        with live(tempo=tempo, tracks=[track("Drums")]) as c, bridge(c) as b, client(b.listening_port) as cl:
            for key, value in set_up.items():
                setattr(c.set, key, value)
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": self.plan(tracks, target)})
            after = c.look(lambda song: [(t.name, [read(clip) for clip in t.arrangement_clips] if target == "arrangement" else
                                          [read(s.clip) for s in t.clip_slots if s.has_clip]) for t in song.tracks])
            return reply, after, list(c.main.trace), list(c.log)


def read(clip):
    """What the clip plays: warping, looping, start, end, start marker and every warp marker Live
    reports, its hidden one included, all as Live reads them."""
    return {"warping": clip.warping, "looping": clip.looping, "start": clip.start_time,
            "end": clip.end_time if clip.start_time is not None else None, "startMarker": clip.start_marker,
            "loop": (clip.loop_start, clip.loop_end), "markers": [(m.beat_time, m.sample_time) for m in clip.warp_markers]}


class MarkersTest(MarkersCase):
    def assert_markers(self, have, planned):
        """Every planned marker, in order, then Live's hidden one on the last segment's tempo."""
        self.assertEqual(len(have), len(planned) + 1)
        for (b, s), (pb, ps) in zip(have, planned):
            self.assertAlmostEqual(b, pb, places=9)
            self.assertAlmostEqual(s, ps, places=9)
        (b0, s0), (b1, s1) = planned[-2:]
        self.assertAlmostEqual(have[-1][0], b1 + 1 / 32.0)
        self.assertAlmostEqual(have[-1][1], s1 + (s1 - s0) / (b1 - b0) / 32.0)

    def test_a_long_stem_live_loads_unwarped_gets_exactly_the_planned_markers(self):
        stem = self.stem(beats=128)  # 62 s, which Live loads unwarped
        reply, after, trace, log = self.send([stem])
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 1, "clips": 1, "locators": 0, "unwarped": 0}, log)
        (name, clips), = after[1:]
        clip = clips[0]
        self.assertEqual((name, clip["warping"], clip["looping"], clip["start"], clip["startMarker"]), ("BASS · Song", True, False, 16.0, 0.0))
        self.assertAlmostEqual(clip["end"], 16 + stem["lengthBeats"], places=6)
        self.assertAlmostEqual(stem["lengthBeats"], 128.5, places=1)
        self.assert_markers(clip["markers"], stem["markers"])
        # Live's one marker at (0, 0) was already the plan's first: the rest are added, none taken out.
        self.assertEqual([e[0] for e in trace if "warp_marker" in e[0]], ["add_warp_marker"] * 128)

    def test_lives_own_tempo_guess_goes_and_the_planned_markers_come_in(self):
        def guess(seconds):  # Live heard 125 BPM from a first transient 0.08 s in
            return [(4.0 * k, 0.08 + 4.0 * k * 60 / 125.0) for k in range(int((seconds - 0.08) * 125 / 240) + 1)]

        stem = self.stem(beats=128)
        reply, after, trace, log = self.send([stem], _auto_warp=guess)
        self.assertTrue(reply["ok"], reply)
        clip = after[1][1][0]
        self.assert_markers(clip["markers"], stem["markers"])
        removed = [e[2] for e in trace if e[0] == "remove_warp_marker"]
        self.assertEqual(len(removed), len(guess(62.0)))  # every guess of Live's, its first one last
        self.assertEqual(removed[-1], 0.0)
        self.assertEqual(clip["start"], 16.0)

    def test_a_short_stem_live_reads_as_a_loop_stops_looping_and_ends_at_its_length(self):
        stem = self.stem(beats=16)  # 7.8 s, which Live reads as a 4-bar loop with its own marker on the last sample
        reply, after, _, log = self.send([stem])
        self.assertTrue(reply["ok"], (reply, log))
        clip = after[1][1][0]
        self.assertEqual((clip["looping"], clip["startMarker"]), (False, 0.0))
        self.assertAlmostEqual(clip["end"] - clip["start"], stem["lengthBeats"], places=6)
        self.assert_markers(clip["markers"], stem["markers"])

    def test_when_beat_0_falls_before_the_file_the_clip_starts_with_the_file_and_beat_0_stays_on_start_beat(self):
        """The engine's markers count from the render's bar line, which may come before the
        source's first sample: here beat 0 would be 0.31 s before it. Live cannot start a clip
        before its file, so the clip starts where the file does, at the beat that sample plays on."""
        times = drifting_beats(130, first=-0.31)
        path = write_seconds("{}/early.wav".format(self.dir), times[-1] + 0.25)
        markers = [[float(k), t] for k, t in enumerate(times) if t >= 0]  # the engine sends the beats in the file
        stem = {"name": "VOCALS · Song", "color": "#ff8fd0", "file": path, "muted": False, "startBeat": 32,
                "lengthBeats": 129 + 0.25 / (times[-1] - times[-2]), "warp": "markers", "markers": markers}
        reply, after, _, log = self.send([stem])
        self.assertTrue(reply["ok"], (reply, log))
        clip = after[1][1][0]
        first = markers[0][0] - markers[0][1] * (markers[1][0] - markers[0][0]) / (markers[1][1] - markers[0][1])
        self.assertAlmostEqual(first, 0.64, places=2)  # 0.31 s at 123.6 BPM
        self.assertAlmostEqual(clip["startMarker"], first, places=5)
        # Song beat start_time plays clip beat start_marker: clip beat 0 is on startBeat.
        self.assertAlmostEqual(clip["start"] - clip["startMarker"], 32.0, places=9)
        self.assertAlmostEqual(clip["end"], 32 + stem["lengthBeats"], places=6)
        self.assert_markers(clip["markers"], markers)

    def test_marker_writes_are_spread_over_many_ticks(self):
        ticks = []
        stem = self.stem(beats=128)
        with mock.patch.object(StemistaBridge, "TICK_SECONDS", 0), live(tempo=124.0) as c, bridge(c) as b, client(b.listening_port) as cl:
            end_tick = c.main.tick_end
            c.main.tick_end = lambda: (ticks.append(1), end_tick())
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": self.plan([stem])})
        self.assertTrue(reply["ok"])
        self.assertGreater(len(ticks), 128)  # one marker a tick at most, here: Live draws and plays in between

    def test_markers_and_pins_mix_in_one_plan(self):
        render = self.wav("drums.wav", 64, bpm=124.0)
        pin = {"name": "DRUMS · Song", "color": "#ff6b81", "file": render, "muted": False, "startBeat": 16, "lengthBeats": 64.0,
               "warp": "pin", "markers": None}
        reply, after, _, _ = self.send([pin, self.stem(beats=64)])
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 2, "clips": 2, "locators": 0, "unwarped": 0})
        self.assertEqual([name for name, _ in after], ["Drums", "DRUMS · Song", "BASS · Song"])


class MarkersFailTest(MarkersCase):
    """What Live will not take ends the apply with an error that names the track, which is taken
    out again: the tracks before it stay, whole."""

    def before(self):
        render = self.wav("drums.wav", 64, bpm=124.0)
        return {"name": "DRUMS · Song", "color": "#ff6b81", "file": render, "muted": False, "startBeat": 16, "lengthBeats": 64.0,
                "warp": "pin", "markers": None}

    def assert_taken_back(self, reply, after, trace, error):
        self.assertEqual({k: reply[k] for k in ("ok", "tracks", "clips", "locators", "unwarped")},
                         {"ok": False, "tracks": 1, "clips": 1, "locators": 0, "unwarped": 0})
        self.assertTrue(reply["error"].startswith("BASS · Song: "), reply)
        self.assertIn(error, reply["error"])
        self.assertTrue(reply["error"].endswith("; its track was taken out again"), reply)
        self.assertEqual([name for name, _ in after], ["Drums", "DRUMS · Song"])
        self.assertEqual(undo_calls(trace), ["begin_undo_step", "end_undo_step"])

    def test_markers_live_refuses_fail_the_track(self):
        reply, after, trace, _ = self.send([self.before(), self.stem(beats=64), self.stem("OTHER · Song", beats=64)],
                                           _refused={"add_warp_marker"})
        self.assert_taken_back(reply, after, trace, "warp markers: 64 of the 65 planned are missing, the first at beat 1")

    def test_a_guess_live_keeps_off_the_map_fails_the_track(self):
        def guess(seconds):
            return [(0.0, 0.05), (4.0, 2.0), (8.0, 3.9)]

        reply, after, trace, _ = self.send([self.before(), self.stem(beats=64)], _auto_warp=guess,
                                           _refused={"remove_warp_marker", "move_warp_marker"})
        self.assert_taken_back(reply, after, trace, "warp markers: ")
        self.assertIn("of Live's bend them", reply["error"])

    def test_a_marker_past_the_files_end_fails_the_track(self):
        stem = self.stem(beats=64)
        stem["markers"] = stem["markers"] + [[stem["markers"][-1][0] + 1, stem["markers"][-1][1] + 0.6]]
        reply, after, trace, _ = self.send([self.before(), stem])
        self.assert_taken_back(reply, after, trace, "past the file's end")

    def test_a_clip_live_will_not_warp_fails_the_track(self):
        stem = self.stem(beats=128)  # Live loads it unwarped, and here takes warping = True and changes nothing
        ignored = property(lambda clip: clip._warping, lambda clip, value: None)
        with mock.patch.object(Clip, "warping", ignored), live(tempo=124.0) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": self.plan([stem])})
            after = c.look(names)
        self.assertEqual((reply["ok"], reply["tracks"]), (False, 0))
        self.assertEqual(reply["error"], "BASS · Song: Live left warping off; its track was taken out again")
        self.assertEqual(after, [])


if __name__ == "__main__":
    unittest.main()
