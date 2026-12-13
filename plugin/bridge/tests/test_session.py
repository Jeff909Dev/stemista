"""apply to the Session: a new scene at the end, named, and one clip per track in its slot, looping
over the whole file, against a fake Live whose Session already holds the user's scenes and clips."""
import unittest

from fake_live import Folder, StemistaBridge, bridge, client, fail_at, live, names, track, undo_calls, write_seconds
from test_markers import drifting_beats


class SessionCase(Folder):
    def stem(self, name, beats=64, bpm=124.0, muted=False, color="#ff8fd0"):
        path = self.wav("{}.wav".format(name.split(" ")[0].lower()), beats, bpm)
        return {"name": name, "color": color, "file": path, "muted": muted, "startBeat": 0, "lengthBeats": float(beats),
                "warp": "pin", "markers": None}

    def plan(self, tracks, at_selected=False, scene="Robot Heart"):
        return {"target": "session", "tempo": None, "atSelected": at_selected, "tracks": tracks, "locators": [], "sceneName": scene}

    def user_set(self, **more):
        """Scenes Verse and Chorus, a Drums track with a clip in Verse and an empty Keys track."""
        user = self.wav("user.wav", 4)
        return live(tempo=124.0, tracks=[track("Drums", slots=[(0, user, "drum loop")]), track("Keys")], scenes=["Verse", "Chorus"], **more)

    def apply(self, cl, plan, id=1):
        return cl.ask({"id": id, "cmd": "apply", "plan": plan})


def slot_clip(song, index, scene):
    clip = song.tracks[index].clip_slots[scene].clip
    seconds = clip.sample_length / clip.sample_rate
    return (clip.warping, clip.looping, round(clip.loop_start, 6), round(clip.loop_end, 6), round(StemistaBridge._file_end_beat(clip, seconds), 6))


class SessionTest(SessionCase):
    def test_a_new_scene_at_the_end_holds_one_clip_per_track(self):
        stems = [self.stem("VOCALS · Robot Heart"), self.stem("DRUMS · Robot Heart", color="#ff6b81"),
                 self.stem("FULL MIX · Robot Heart", color="#8b93ff", muted=True)]
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan(stems))
            after = c.look()
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 3, "clips": 3, "locators": 0, "unwarped": 0})
        self.assertEqual(after["scenes"], ["Verse", "Chorus", "Robot Heart"])
        self.assertEqual(after["tracks"], [
            ("Drums", False, 0, [], ["drum loop", None, None]),
            ("Keys", False, 0, [], [None, None, None]),
            ("VOCALS · Robot Heart", False, 0, [], [None, None, "vocals"]),
            ("DRUMS · Robot Heart", False, 28, [], [None, None, "drums"]),
            ("FULL MIX · Robot Heart", True, 10, [], [None, None, "full"]),
        ])
        self.assertEqual(undo_calls(c.main.trace), ["begin_undo_step", "end_undo_step"])

    def test_at_selected_puts_the_tracks_after_the_selected_one(self):
        with self.user_set(selected=0) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan([self.stem("VOCALS · Robot Heart"), self.stem("BASS · Robot Heart")], at_selected=True))
            after = c.look(names)
        self.assertEqual(after, ["Drums", "VOCALS · Robot Heart", "BASS · Robot Heart", "Keys"])

    def test_each_clip_loops_over_its_whole_file_warped_at_its_length(self):
        long, short = self.stem("VOCALS · Robot Heart", beats=248), self.stem("PERC · Robot Heart", beats=8, bpm=62.0)
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan([long, short]))
            clips = c.look(lambda song: [slot_clip(song, 2, 2), slot_clip(song, 3, 2)])
        self.assertEqual(reply["unwarped"], 0)
        # 248 beats (120 s) Live loads unwarped, and 8 beats at 62 BPM that it reads as a 4-bar loop.
        self.assertEqual(clips, [(True, True, 0.0, 248.0, 248.0), (True, True, 0.0, 8.0, 8.0)])

    def test_a_stem_live_will_not_pin_plays_unwarped_and_counts(self):
        short = self.stem("PERC · Robot Heart", beats=8, bpm=62.0)
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            c.set._refused = {"add_warp_marker", "move_warp_marker", "remove_warp_marker"}
            reply = self.apply(cl, self.plan([short]))
            warping = c.look(lambda song: song.tracks[2].clip_slots[2].clip.warping)
        self.assertEqual((reply["ok"], reply["clips"], reply["unwarped"]), (True, 1, 1))
        self.assertIs(warping, False)

    def test_markers_in_a_slot_loop_from_the_first_bar_inside_the_file(self):
        times = drifting_beats(130, first=-0.31)  # beat 0 is 0.31 s before the file: its first bar line inside is beat 4
        path = write_seconds("{}/bass.wav".format(self.dir), times[-1] + 0.25)
        markers = [[float(k), t] for k, t in enumerate(times) if t >= 0]
        length = 129 + 0.25 / (times[-1] - times[-2])
        stem = {"name": "BASS · Robot Heart", "color": "#8b93ff", "file": path, "muted": False, "startBeat": 0, "lengthBeats": length,
                "warp": "markers", "markers": markers}
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan([stem]))
            clip = c.look(lambda song: song.tracks[2].clip_slots[2].clip)
            state = c.look(lambda song: (clip.warping, clip.looping, clip.start_marker, clip.loop_start, round(clip.loop_end, 6), len(clip.warp_markers)))
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(state, (True, True, 4.0, 4.0, round(length, 6), len(markers) + 1))

    def test_an_empty_plan_makes_no_scene(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.assertTrue(self.apply(cl, self.plan([]))["ok"])
            self.assertEqual(c.look()["scenes"], ["Verse", "Chorus"])

    def test_a_failure_before_any_clip_lands_takes_the_scene_out_too(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            fail_at(c, clip=1)
            reply = self.apply(cl, self.plan([self.stem("VOCALS · Robot Heart"), self.stem("BASS · Robot Heart")]))
            after = c.look()
        self.assertEqual(reply, {"id": 1, "ok": False, "tracks": 0, "clips": 0, "locators": 0, "unwarped": 0,
                                 "error": "VOCALS · Robot Heart: Live refused it; its track was taken out again"})
        self.assertEqual(after["scenes"], ["Verse", "Chorus"])
        self.assertEqual([t[0] for t in after["tracks"]], ["Drums", "Keys"])

    def test_a_failure_after_a_clip_landed_keeps_the_scene_with_it(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            fail_at(c, clip=2)
            reply = self.apply(cl, self.plan([self.stem("VOCALS · Robot Heart"), self.stem("BASS · Robot Heart")]))
            after = c.look()
        self.assertEqual((reply["ok"], reply["tracks"], reply["clips"]), (False, 1, 1))
        self.assertEqual(after["scenes"], ["Verse", "Chorus", "Robot Heart"])
        self.assertEqual(after["tracks"][2], ("VOCALS · Robot Heart", False, 0, [], [None, None, "vocals"]))
        self.assertEqual(len(after["tracks"]), 3)

    def test_a_scene_the_user_adds_meanwhile_never_gets_the_clips(self):
        from unittest import mock
        from fake_live import gate
        with mock.patch.object(StemistaBridge, "TICK_SECONDS", 0), self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reached, go = gate(c, "track", 2)
            cl.send({"id": 1, "cmd": "apply", "plan": self.plan([self.stem("VOCALS · Robot Heart"), self.stem("BASS · Robot Heart")])})
            self.assertTrue(reached.wait(5))
            c.main.post(lambda: c.set.create_scene(-1))  # the user's, after the send's, before the next tick
            go.set()
            self.assertTrue(cl.receive()["ok"])
            after = c.look()
        self.assertEqual(after["scenes"], ["Verse", "Chorus", "Robot Heart", ""])
        self.assertEqual([t[4] for t in after["tracks"][2:]], [[None, None, "vocals", None], [None, None, "bass", None]])


if __name__ == "__main__":
    unittest.main()
