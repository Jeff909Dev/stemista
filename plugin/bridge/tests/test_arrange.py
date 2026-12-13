"""apply to the Arrangement against a fake Live that already holds the user's tracks: where the
tracks go, what they are called, their color and mute, where the clips start, how "pin" keeps each
clip on the grid, the tempo, the one undo step and the locators. The fake fails any LOM read or
write off Live's main thread, so every test also checks that."""
import unittest

from fake_live import BRIDGE_NAME, Folder, StemistaBridge, bridge, client, live, names, playhead, track, undo_calls

PINK, RED, BLUE = "#ff8fd0", "#ff6b81", "#8b93ff"  # VOCALS, DRUMS and BASS lanes


def clip_of(song, index):
    """The first Arrangement clip of the track at index: (warping, start, end, its file's end beat,
    visible warp markers as (beat, seconds), rounded)."""
    clip = song.tracks[index].arrangement_clips[0]
    seconds = clip.sample_length / clip.sample_rate
    markers = StemistaBridge._visible(clip)
    return (clip.warping, round(clip.start_time, 4), round(clip.end_time, 4), round(StemistaBridge._file_end_beat(clip, seconds), 4),
            [(round(b, 4), round(s, 4)) for b, s in markers])


class ArrangeCase(Folder):
    def stem(self, name, beats=64, start=0, bpm=120.0, muted=False, color=PINK, file=None):
        """A print render of `beats` at `bpm`, sent to start at `start`."""
        path = file or self.wav("{}-{}-{}.wav".format(name.split(" ")[0].lower(), beats, bpm), beats, bpm)
        return {"name": name, "color": color, "file": path, "muted": muted, "startBeat": start, "lengthBeats": float(beats),
                "warp": "pin", "markers": None}

    def plan(self, tracks, tempo=None, at_selected=False, locators=()):
        return {"target": "arrangement", "tempo": tempo, "atSelected": at_selected, "tracks": tracks,
                "locators": [{"beat": b, "name": n} for b, n in locators], "sceneName": None}

    def user_set(self, selected=1, **more):
        """The user's Drums (with a clip), Keys and Pads tracks, a locator, the playhead not at 0."""
        user = self.wav("user.wav", 4)
        tracks = [track("Drums", clips=[(user, 0, "my beat")]), track("Keys"), track("Pads")]
        return live(tracks=tracks, cues=[(0.0, "Start")], playhead=3.5, selected=selected, **more)

    def apply(self, cl, plan, id=1):
        return cl.ask({"id": id, "cmd": "apply", "plan": plan})

    def three(self, **fields):
        return [self.stem("VOCALS · Song", start=8, color=PINK, **fields), self.stem("DRUMS · Song", start=8, color=RED, **fields),
                self.stem("FULL MIX · Song", start=8, color=BLUE, muted=True, **fields)]


class TracksTest(ArrangeCase):
    def test_at_selected_puts_the_tracks_right_after_the_selected_one_in_plan_order(self):
        with self.user_set(selected=1) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan(self.three(), at_selected=True))
            after = c.look()
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 3, "clips": 3, "locators": 0, "unwarped": 0})
        self.assertEqual(after["tracks"], [
            ("Drums", False, 0, [("my beat", 0.0, 4.0)], [None, None]),
            ("Keys", False, 0, [], [None, None]),
            ("VOCALS · Song", False, 0, [("vocals-64-120.0", 8.0, 72.0)], [None, None]),
            ("DRUMS · Song", False, 28, [("drums-64-120.0", 8.0, 72.0)], [None, None]),
            ("FULL MIX · Song", True, 10, [("full-64-120.0", 8.0, 72.0)], [None, None]),
            ("Pads", False, 0, [], [None, None]),
        ])

    def test_without_at_selected_the_tracks_go_after_the_last_track(self):
        with self.user_set(selected=0) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three(), at_selected=False))
            after = c.look(names)
        self.assertEqual(after, ["Drums", "Keys", "Pads", "VOCALS · Song", "DRUMS · Song", "FULL MIX · Song"])

    def test_at_selected_with_the_last_track_selected_appends(self):
        with self.user_set(selected=2) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three(), at_selected=True))
            after = c.look(names)
            created = [e for e in c.main.trace if e[0] == "create_audio_track"]
        self.assertEqual(after, ["Drums", "Keys", "Pads", "VOCALS · Song", "DRUMS · Song", "FULL MIX · Song"])
        self.assertEqual(created, [("create_audio_track", -1)] * 3)  # Live's index for the end, never len(tracks)

    def test_at_selected_with_the_master_a_return_or_nothing_selected_appends(self):
        for selected in ("master", "return", None):
            with self.subTest(selected=selected), self.user_set(selected=selected, returns=["A-Reverb"]) as c, bridge(c) as b, \
                    client(b.listening_port) as cl:
                self.assertTrue(self.apply(cl, self.plan(self.three(), at_selected=True))["ok"])
                self.assertEqual(c.look(names), ["Drums", "Keys", "Pads", "VOCALS · Song", "DRUMS · Song", "FULL MIX · Song"])

    def test_at_selected_in_an_empty_set(self):
        with live(tracks=(), selected=None) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three(), at_selected=True))
            self.assertEqual(c.look(names), ["VOCALS · Song", "DRUMS · Song", "FULL MIX · Song"])

    def test_a_track_the_user_adds_between_two_ticks_never_splits_the_send(self):
        from unittest import mock
        from fake_live import gate
        with mock.patch.object(StemistaBridge, "TICK_SECONDS", 0), self.user_set(selected=0) as c, bridge(c) as b, \
                client(b.listening_port) as cl:
            reached, go = gate(c, "track", 2)
            cl.send({"id": 1, "cmd": "apply", "plan": self.plan(self.three(), at_selected=True)})
            self.assertTrue(reached.wait(5))
            c.main.post(lambda: c.set.create_audio_track(0))  # the user's, at the top, before the next tick
            go.set()
            self.assertTrue(cl.receive()["ok"])
            after = c.look(names)
        self.assertEqual(after, ["6-Audio", "Drums", "VOCALS · Song", "DRUMS · Song", "FULL MIX · Song", "Keys", "Pads"])

    def test_each_clip_starts_at_its_own_beat(self):
        stems = [self.stem("VOCALS · Song", start=0), self.stem("DRUMS · Song", start=4.5), self.stem("BASS · Song", start=1000)]
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(stems))
            starts = c.look(lambda song: [(t.name, t.arrangement_clips[0].start_time) for t in song.tracks])
        self.assertEqual(starts, [("VOCALS · Song", 0.0), ("DRUMS · Song", 4.5), ("BASS · Song", 1000.0)])

    def test_only_a_muted_track_is_written_muted(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three()))
            muted = [e[1:] for e in c.main.trace if e[:3] == ("set", "Track", "mute")]
        self.assertEqual(muted, [("Track", "mute", True)])


class PinTest(ArrangeCase):
    """Each "pin" clip ends up warped, its file's last sample on lengthBeats, the clip ending there,
    with no marker of Live's in between: it follows a later tempo change on the grid."""

    def send(self, stems, tempo=120.0, **set_up):
        with live(tempo=tempo) as c, bridge(c) as b, client(b.listening_port) as cl:
            for key, value in set_up.items():
                setattr(c.set, key, value)
            reply = self.apply(cl, self.plan(stems))
            clips = [c.look(lambda song, i=i: clip_of(song, i)) for i in range(len(stems))]
            return reply, clips, list(c.main.trace), list(c.log)

    def marker_calls(self, trace):
        return [e[0] for e in trace if "warp_marker" in e[0]]

    def test_a_render_at_lives_tempo_is_warped_with_no_marker_call(self):
        reply, clips, trace, _ = self.send([self.stem("VOCALS · Song", beats=256, bpm=120.0)])  # 2 min, which Live loads unwarped
        self.assertEqual(reply["unwarped"], 0)
        self.assertEqual(clips, [(True, 0.0, 256.0, 256.0, [(0.0, 0.0)])])
        self.assertEqual(self.marker_calls(trace), [])

    def test_a_render_at_another_tempo_gets_its_end_pinned(self):
        # Rendered at 124 for 256 beats: 123.87 s, which at Live's 120 would last 247.7 beats.
        reply, clips, trace, log = self.send([self.stem("VOCALS · Song", beats=256, bpm=124.0)])
        self.assertEqual(reply["unwarped"], 0, log)
        self.assertEqual(clips, [(True, 0.0, 256.0, 256.0, [(0.0, 0.0), (256.0, 123.871)])])
        self.assertEqual(self.marker_calls(trace), ["add_warp_marker"])

    def test_lives_own_tempo_guess_is_taken_out_before_the_end_is_pinned(self):
        """With Auto-Warp, Live may put its own markers in when warp goes on: here a guess of 123
        BPM from a first transient 0.05 s in. A render is already at the tempo, so they go."""
        def guess(seconds):
            return [(4.0 * k, 0.05 + 4.0 * k * 60 / 123.0) for k in range(int((seconds - 0.05) * 123 / 240) + 1)]

        reply, clips, _, log = self.send([self.stem("VOCALS · Song", beats=256, bpm=124.0)], _auto_warp=guess)
        self.assertEqual(reply["unwarped"], 0, "\n".join(log))
        self.assertEqual(clips, [(True, 0.0, 256.0, 256.0, [(0.0, 0.0), (256.0, 123.871)])])

    def test_a_short_file_live_reads_as_a_loop_has_lives_end_marker_moved(self):
        # 8 beats of audio planned as 8, which Live reads as 4 bars: its own marker on the last sample goes to beat 8.
        reply, clips, trace, _ = self.send([self.stem("VOCALS · Song", beats=8, bpm=60.0)])
        self.assertEqual(reply["unwarped"], 0)
        self.assertEqual(clips, [(True, 0.0, 8.0, 8.0, [(0.0, 0.0), (8.0, 8.0)])])
        self.assertEqual(self.marker_calls(trace), ["move_warp_marker"])

    def test_a_move_live_refuses_or_ignores_is_replaced(self):
        for how in ("_refused", "_ignored"):
            with self.subTest(how):
                reply, clips, trace, log = self.send([self.stem("VOCALS · Song", beats=8, bpm=60.0)], **{how: {"move_warp_marker"}})
                self.assertEqual((reply["unwarped"], clips[0][:4]), (0, (True, 0.0, 8.0, 8.0)))
                self.assertEqual(self.marker_calls(trace), ["move_warp_marker", "remove_warp_marker", "add_warp_marker"])
                self.assertTrue(any(line.startswith(BRIDGE_NAME + ": move_warp_marker") for line in log), log)

    def test_when_live_takes_no_marker_the_clip_plays_unwarped_and_counts(self):
        for refused in ({"move_warp_marker", "remove_warp_marker"}, {"move_warp_marker", "add_warp_marker"}):
            with self.subTest(sorted(refused)):
                reply, clips, _, log = self.send([self.stem("VOCALS · Song", beats=8, bpm=60.0), self.stem("DRUMS · Song", beats=256)],
                                                 _refused=refused)
                self.assertEqual((reply["ok"], reply["clips"], reply["unwarped"]), (True, 2, 1))
                self.assertEqual(clips[0][0], False)  # plays at its own speed: right at this tempo
                self.assertEqual(clips[1][:4], (True, 0.0, 256.0, 256.0))  # needed no marker
                self.assertTrue(any("on vocals-8-60.0 failed: refused" in line for line in log), log)  # Live names the clip after its file

    @staticmethod
    def guess(seconds):
        return [(0.0, 0.0), (64.0, 31.0), (128.0, 62.5)]

    def test_a_guess_live_will_not_remove_is_moved_onto_the_line(self):
        reply, clips, _, log = self.send([self.stem("VOCALS · Song", beats=256, bpm=124.0)], _auto_warp=self.guess,
                                         _refused={"remove_warp_marker"})
        self.assertEqual(reply["unwarped"], 0, log)
        self.assertEqual(clips[0][:4], (True, 0.0, 256.0, 256.0))
        self.assertEqual(clips[0][4], [(0.0, 0.0), (64.0666, 31.0), (129.1666, 62.5), (256.0, 123.871)])

    def test_a_guess_live_will_neither_remove_nor_move_leaves_the_clip_unwarped_and_counted(self):
        reply, clips, _, log = self.send([self.stem("VOCALS · Song", beats=256, bpm=124.0)], _auto_warp=self.guess,
                                         _refused={"remove_warp_marker", "move_warp_marker"})
        self.assertEqual(reply["unwarped"], 1, log)
        self.assertEqual(clips[0][0], False)


class TempoTest(ArrangeCase):
    def test_the_tempo_is_set_before_anything_else(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan(self.three(), tempo=124.0))
            state = cl.ask({"id": 2, "cmd": "live"})
        writes = [e for e in c.main.trace if e[0] not in ("begin_undo_step", "end_undo_step")]
        self.assertTrue(reply["ok"])
        self.assertEqual(writes[0], ("set", "UndoSong", "tempo", 124.0))
        self.assertEqual(state["tempo"], 124.0)

    def test_a_render_at_the_new_tempo_needs_no_marker(self):
        with live(tempo=120.0) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan([self.stem("VOCALS · Song", beats=248, bpm=124.0)], tempo=124.0))  # 120 s
            clip = c.look(lambda song: clip_of(song, 0))
        self.assertEqual(reply["unwarped"], 0)
        self.assertEqual(clip, (True, 0.0, 248.0, 248.0, [(0.0, 0.0)]))
        self.assertEqual([e for e in c.main.trace if "warp_marker" in e[0]], [])

    def test_no_tempo_leaves_lives_alone(self):
        with live(tempo=118.0) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three(), tempo=None))
            tempo = c.look(lambda song: song.tempo)
        self.assertEqual(tempo, 118.0)
        self.assertEqual([e for e in c.main.trace if e[2:3] == ("tempo",)], [])

    def test_a_plan_of_only_a_tempo_and_locators(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan([], tempo=126.0, locators=[(0, "Bar 1")]))
            state = c.look(lambda song: (song.tempo, len(song.tracks), [(q.time, q.name) for q in song.cue_points]))
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 0, "clips": 0, "locators": 1, "unwarped": 0})
        self.assertEqual(state, (126.0, 0, [(0.0, "Bar 1")]))


class UndoTest(ArrangeCase):
    def test_one_undo_step_wraps_the_whole_apply_tempo_and_locators_included(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three(), tempo=124.0, locators=[(8, "Bar 3")]))
        trace = c.main.trace
        self.assertEqual(trace[0], ("begin_undo_step",))
        self.assertEqual(trace[-1], ("end_undo_step",))
        self.assertEqual(undo_calls(trace), ["begin_undo_step", "end_undo_step"])

    def test_a_live_without_undo_steps_still_applies(self):
        with self.user_set(undo=False) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.assertEqual(self.apply(cl, self.plan(self.three()))["tracks"], 3)
            self.assertEqual(len(c.look(names)), 6)


class LocatorTest(ArrangeCase):
    """Locators go on through set_or_delete_cue under the playhead, as the family's arrangement
    bridge does them in Live 12.3.2: each is checked in cue_points before it is named."""

    LAGS = {"playhead and cue_points late": (True, True), "playhead late": (True, False), "cue_points late": (False, True)}
    LOCATORS = [(8, "Song · bar 1"), (72, "Song · bar 17"), (136, "Song · bar 33")]

    def test_locators_land_on_their_beats_with_their_names_whichever_part_of_live_is_late(self):
        for what, (playhead_lag, cue_lag) in self.LAGS.items():
            with self.subTest(what), self.user_set(playhead_lag=playhead_lag, cue_lag=cue_lag) as c, bridge(c) as b, \
                    client(b.listening_port) as cl:
                reply = self.apply(cl, self.plan(self.three(), locators=self.LOCATORS))
                after, at = c.look(), c.look(playhead)
                self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 3, "clips": 3, "locators": 3, "unwarped": 0})
                self.assertEqual(after["cues"], [(0.0, "Start"), (8.0, "Song · bar 1"), (72.0, "Song · bar 17"), (136.0, "Song · bar 33")])
                self.assertEqual(at, 3.5)  # the playhead goes back where it was

    def test_a_locator_of_the_users_on_a_planned_beat_stays_and_is_not_counted(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan(self.three(), locators=[(0, "Song · bar 1"), (64, "Song · bar 17")]))
            cues = c.look()["cues"]
        self.assertEqual(reply["locators"], 1)
        self.assertEqual(cues, [(0.0, "Start"), (64.0, "Song · bar 17")])
        self.assertTrue(any("beat 0.0 has the locator 'Start'" in line for line in c.log), c.log)

    def test_a_locator_already_there_with_its_name_counts_without_a_write(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan([], locators=[(16, "Song · bar 3")]))
            writes = len(c.main.trace)
            reply = self.apply(cl, self.plan([], locators=[(16, "Song · bar 3")]), id=2)
        self.assertEqual(reply["locators"], 1)
        self.assertEqual([e for e in c.main.trace[writes:] if e[0] == "set_or_delete_cue"], [])

    def test_locators_stop_a_running_transport_first(self):
        with self.user_set(playing=True) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = self.apply(cl, self.plan(self.three(), locators=self.LOCATORS))
            playing = c.look(lambda song: song.is_playing)
        self.assertEqual(reply["locators"], 3)
        self.assertIs(playing, False)
        calls = [e[0] for e in c.main.trace]
        self.assertLess(calls.index("stop_playing"), calls.index("set_or_delete_cue"))

    def test_without_locators_a_running_transport_keeps_running(self):
        with self.user_set(playing=True) as c, bridge(c) as b, client(b.listening_port) as cl:
            self.apply(cl, self.plan(self.three()))
            playing = c.look(lambda song: song.is_playing)
        self.assertIs(playing, True)

    def test_a_locator_live_never_makes_is_not_counted_and_the_send_still_succeeds(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            c.set._cues_work = False
            reply = self.apply(cl, self.plan(self.three(), locators=self.LOCATORS))
            after = c.look()
        self.assertEqual(reply, {"id": 1, "ok": True, "tracks": 3, "clips": 3, "locators": 0, "unwarped": 0})
        self.assertEqual(after["cues"], [(0.0, "Start")])
        self.assertTrue(any("no locator appeared at beat 8" in line for line in c.log), c.log)

    def test_a_locator_that_lands_on_another_beat_is_deleted_and_not_counted(self):
        with self.user_set() as c, bridge(c) as b, client(b.listening_port) as cl:
            c.set._cue_grid = 4.0  # Live snaps the locator down to the bar
            reply = self.apply(cl, self.plan([], locators=[(8, "A"), (14, "B")]))
            after = c.look()
        self.assertEqual(reply["locators"], 1)
        self.assertEqual(after["cues"], [(0.0, "Start"), (8.0, "A")])
        self.assertTrue(any("for 'B' landed at beat 12.0, not 14.0: deleted" in line for line in c.log), c.log)


if __name__ == "__main__":
    unittest.main()
