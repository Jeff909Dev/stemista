"""e2e.py, driven against the fake Live: over a real socket to serve_fake_live.py in its own
process, and against a fake in this process to look at the set it leaves and at what --live would
do before its yes. Never against Live's 9881."""
import os
import socket
import unittest

from fake_live import Folder, bridge, client, live, names, undo_calls
from serve_fake_live import demo

import e2e


class E2eTest(Folder):
    def run_here(self, fake=True, answer="yes\n", **set_up):
        """e2e.run against a fake Live in this process: (exit code, lines, prompts, the set after,
        the main thread's trace)."""
        lines, asked = [], []

        def ask(prompt):
            asked.append(prompt)
            return answer

        with live(**dict(demo(self.dir), **set_up)) as c, bridge(c) as b:
            self.assertNotIn(b.listening_port, (9878, 9879, 9881))
            code = e2e.run("127.0.0.1", b.listening_port, lines.append, ask=ask, root=os.path.join(self.dir, "wavs"), fake=fake)
            after = c.look()
            bass = c.look(lambda song: next((t.arrangement_clips[0] for t in song.tracks if t.name == "BASS · Bridge e2e" and t.arrangement_clips), None))
            markers = c.look(lambda song: None if bass is None else (len(bass.warp_markers), bass.start_marker, bass.start_time))
            return code, lines, asked, after, markers, list(c.main.trace)

    def test_the_fake_run_passes_every_check_over_a_real_socket(self):
        lines = []
        code = e2e.run_fake(lines.append, seconds=60)
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertTrue(lines[0].startswith("Fake Live on 127.0.0.1:"))
        self.assertNotIn(int(lines[0].rsplit(":", 1)[1]), (9878, 9879, 9881))
        self.assertIn("Live 12.3.2, StemistaBridge 0.1.0, protocol 1", lines)
        self.assertEqual([l for l in lines if l.startswith("FAIL")], [])
        self.assertEqual(lines[-1], "All 21 checks passed")

    def test_the_set_it_leaves(self):
        code, lines, asked, after, markers, trace = self.run_here()
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertEqual(asked, [])  # the fake run never asks
        self.assertEqual([t[0] for t in after["tracks"]], [
            "Drums", "Keys", "VOCALS · Bridge e2e", "DRUMS · Bridge e2e", "FULL MIX · Bridge e2e", "BASS · Bridge e2e", "Pads",
            "VOCALS · Bridge e2e", "BASS · Bridge e2e"])
        self.assertEqual([t[1] for t in after["tracks"]], [False] * 4 + [True] + [False] * 4)
        self.assertEqual(after["scenes"], ["", "", "Bridge e2e"])
        self.assertEqual(after["cues"], [(0.0, "Intro"), (32.0, "Bridge e2e · bar 1"), (64.0, "Bridge e2e · bar 9")])
        # The BASS source starts 0.2 s after its beat 0: the clip starts with the file, its beat 0 on beat 32.
        count, start_marker, start_time = markers
        self.assertEqual(count, 65 + 1)  # the 65 beats inside the file (beat 0 is before it) and Live's hidden marker
        self.assertAlmostEqual(start_time - start_marker, 32.0, places=9)
        self.assertGreater(start_marker, 0.4)
        self.assertEqual(undo_calls(trace), ["begin_undo_step", "end_undo_step"] * 2)  # one Cmd+Z per apply

    def test_live_mode_writes_nothing_until_the_user_types_yes(self):
        for answer, said in (("no\n", "Nothing written."), (None, "Nothing written: this needs a terminal to ask you first.")):
            with self.subTest(answer=answer):
                code, lines, asked, after, _, trace = self.run_here(fake=False, answer=answer)
                self.assertEqual(code, 1)
                self.assertEqual(asked, ["Type yes to write to this Live set: "])
                self.assertEqual(lines[-1], said)
                self.assertEqual(trace, [("read version",)])  # hello and live only read
                self.assertFalse(os.path.exists(os.path.join(self.dir, "wavs")))

    def test_live_mode_never_sets_the_tempo(self):
        code, lines, asked, after, _, trace = self.run_here(fake=False, answer="yes\n")
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertEqual([e for e in trace if e[2:3] == ("tempo",)], [])
        self.assertIn("It leaves Live's tempo alone. The WAVs go to {}".format(os.path.join(self.dir, "wavs")), lines)

    def test_nobody_answering_says_what_to_do(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]  # free once closed: nobody listens there
        lines = []
        self.assertEqual(e2e.run("127.0.0.1", port, lines.append, ask=lambda p: "yes", root=self.dir, fake=True), 1)
        self.assertIn("pick StemistaBridge as a Control Surface", lines[0])

    def test_another_bridge_version_is_refused_before_anything_else(self):
        with live() as c, bridge(c) as b:
            b._commands["hello"] = lambda request: {"ok": True, "name": "StemistaBridge", "version": "0.0.9", "protocol": 1, "live": "12.3.2"}
            lines = []
            code = e2e.run("127.0.0.1", b.listening_port, lines.append, ask=lambda p: "yes", root=self.dir, fake=True)
        self.assertEqual(code, 1)
        self.assertTrue(lines[0].startswith("Refusing: this needs StemistaBridge 0.1.0 with protocol 1"), lines[0])
        self.assertEqual(c.main.trace, [])

    def test_the_command_line_runs_the_fake_unless_told_live(self):
        self.assertEqual(e2e.mode([]), "fake")
        self.assertEqual(e2e.mode(["--fake"]), "fake")
        self.assertEqual(e2e.mode(["--live"]), "live")
        self.assertIsNone(e2e.mode(["--live", "--fake"]))
        self.assertIsNone(e2e.mode(["live"]))
        self.assertEqual((e2e.HOST, e2e.PORT), ("127.0.0.1", 9881))  # only --live talks to Live's port


if __name__ == "__main__":
    unittest.main()
