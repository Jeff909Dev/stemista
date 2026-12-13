"""StemistaBridge over a real socket against a fake Live: the protocol, hello, and how applies share
Live's main thread with other requests (npm run bridge:test)."""
import ast
import os
import re
import unittest
from unittest import mock

from fake_live import BRIDGE_NAME, Client, Folder, StemistaBridge, bridge, client, gate, live, names, undo_calls

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACT = os.path.join(HERE, "..", "..", "..", "shared", "contract.ts")


def contract_constant(name):
    with open(CONTRACT, encoding="utf-8") as f:
        return re.search(r"export const {} = (.+);".format(name), f.read()).group(1).strip('"')


class BridgeCase(Folder):
    def stem(self, name="VOCALS · Song", beats=32, **fields):
        track = {"name": name, "color": "#ff8fd0", "file": self.wav(name.split(" ")[0].lower() + ".wav", beats), "muted": False,
                 "startBeat": 0, "lengthBeats": beats, "warp": "pin", "markers": None}
        track.update(fields)
        return track

    def plan(self, tracks=None, **fields):
        plan = {"target": "arrangement", "tempo": None, "atSelected": False, "tracks": [self.stem()] if tracks is None else tracks,
                "locators": [], "sceneName": None}
        plan.update(fields)
        return plan


class ProtocolTest(BridgeCase):
    def test_hello_names_the_bridge_its_version_protocol_and_live(self):
        with live(version=(12, 3, 2)) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = cl.ask({"id": 1, "cmd": "hello"})
        self.assertEqual(reply, {"id": 1, "ok": True, "name": "StemistaBridge", "version": "0.1.0", "protocol": 1, "live": "12.3.2"})

    def test_the_version_protocol_and_port_are_the_contracts(self):
        self.assertEqual(StemistaBridge.BRIDGE_VERSION, contract_constant("BRIDGE_VERSION"))
        self.assertEqual(StemistaBridge.PROTOCOL_VERSION, int(contract_constant("BRIDGE_PROTOCOL")))
        self.assertEqual(StemistaBridge.DEFAULT_PORT, int(contract_constant("BRIDGE_PORT")))
        self.assertEqual(StemistaBridge.NAME, BRIDGE_NAME)

    def test_the_id_comes_back_as_it_was_sent(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            for request_id in (7, "a-1", None, [1, 2], {"n": 1}):
                with self.subTest(request_id=request_id):
                    self.assertEqual(cl.ask({"id": request_id, "cmd": "hello"})["id"], request_id)

    def test_a_line_that_is_not_a_json_object_is_a_bad_request(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            for line in (b"{nope\n", b"[1, 2]\n", b"42\n", b"\"hello\"\n", b"\xff\xfe\n"):
                with self.subTest(line=line):
                    cl.send_raw(line)
                    self.assertEqual(cl.receive(), {"id": None, "ok": False, "error": "bad request"})
            # The connection still works after them, and blank lines get no reply.
            cl.send_raw(b"\n  \n")
            self.assertTrue(cl.ask({"id": 2, "cmd": "hello"})["ok"])

    def test_an_unknown_or_missing_command(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            self.assertEqual(cl.ask({"id": 4, "cmd": "explode"}), {"id": 4, "ok": False, "error": "unknown command"})
            self.assertEqual(cl.ask({"id": 5}), {"id": 5, "ok": False, "error": "unknown command"})

    def test_requests_sent_together_get_their_replies_in_order(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            cl.send({"id": 1, "cmd": "live"}, {"id": 2, "cmd": "hello"}, {"id": 3, "cmd": "nope"})
            self.assertEqual([cl.receive()["id"] for _ in range(3)], [1, 2, 3])

    def test_a_request_split_across_packets_is_read_whole(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            cl.send_raw(b'{"id": 1, "cm')
            cl.send_raw(b'd": "hello"}\n{"id": 2, "cmd": "live"}\n')
            self.assertEqual([cl.receive()["id"], cl.receive()["id"]], [1, 2])

    def test_a_plan_that_breaks_the_protocol_is_refused_before_any_write(self):
        good = self.plan()
        stem = good["tracks"][0]

        def with_stem(**fields):
            return dict(good, tracks=[dict(stem, **fields)])

        def markers(pairs):
            return with_stem(warp="markers", markers=pairs)

        broken = {
            "no plan": None,
            "a plan that is a list": [],
            "an unknown target": dict(good, target="clip"),
            "a tempo that is a string": dict(good, tempo="124"),
            "a tempo below Live's": dict(good, tempo=10),
            "a tempo above Live's": dict(good, tempo=1000),
            "a tempo that is not finite": dict(good, tempo=float("nan")),
            "atSelected missing": {k: v for k, v in good.items() if k != "atSelected"},
            "atSelected that is a number": dict(good, atSelected=1),
            "tracks missing": {k: v for k, v in good.items() if k != "tracks"},
            "locators missing": {k: v for k, v in good.items() if k != "locators"},
            "a session without a scene name": dict(good, target="session"),
            "a track that is a string": dict(good, tracks=["VOCALS"]),
            "a track without a name": with_stem(name=""),
            "a color that is not #rrggbb": with_stem(color="pink"),
            "a color without its #": with_stem(color="ff8fd0"),
            "a file that is not there": with_stem(file="/nowhere/vocals.wav"),
            "a relative file": with_stem(file="vocals.wav"),
            "muted that is a string": with_stem(muted="no"),
            "a startBeat that is a bool": with_stem(startBeat=True),
            "a negative startBeat": with_stem(startBeat=-4),
            "a startBeat past Live's last beat": with_stem(startBeat=1576801),
            "a lengthBeats of 0": with_stem(lengthBeats=0),
            "an unknown warp": with_stem(warp="stretch"),
            "markers without markers": with_stem(warp="markers", markers=None),
            "a single marker": markers([[0, 0.0]]),
            "a marker that is not a pair": markers([[0, 0.0], [1]]),
            "a marker of strings": markers([[0, 0.0], ["1", "0.5"]]),
            "a marker before the file": markers([[0, -0.1], [1, 0.4]]),
            "markers that go back in beats": markers([[0, 0.0], [2, 0.5], [1, 1.0]]),
            "markers that go back in seconds": markers([[0, 0.0], [1, 0.5], [2, 0.5]]),
            "markers whose clip ends before the file starts": with_stem(warp="markers", markers=[[8, 1.0], [9, 1.5]], lengthBeats=4),
            "a locator without a name": dict(good, locators=[{"beat": 0}]),
            "a locator before beat 0": dict(good, locators=[{"beat": -1, "name": "A"}]),
        }
        zero = {"tracks": 0, "clips": 0, "locators": 0, "unwarped": 0}
        with live() as c, bridge(c) as b, client(b.listening_port) as cl:
            for what, plan in broken.items():
                with self.subTest(what):
                    reply = cl.ask({"id": 1, "cmd": "apply", "plan": plan} if plan is not None else {"id": 1, "cmd": "apply"})
                    self.assertIs(reply["ok"], False, reply)
                    self.assertTrue(reply["error"].startswith("bad request: "), reply)
                    self.assertEqual({k: reply[k] for k in zero}, zero)
        self.assertEqual(c.main.trace, [])

    def test_the_bridge_parses_as_python_3_7(self):
        path = os.path.join(os.path.dirname(StemistaBridge.__file__), "__init__.py")
        with open(path, encoding="utf-8") as f:
            ast.parse(f.read(), path, feature_version=(3, 7))

    def test_the_bridge_imports_only_the_standard_library_and_lives_modules(self):
        path = os.path.join(os.path.dirname(StemistaBridge.__file__), "__init__.py")
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read(), path)
        imported = {alias.name.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
        imported |= {node.module.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)}
        self.assertEqual(imported - {"Live", "_Framework"}, imported & set(__import__("sys").stdlib_module_names))

    def test_disconnect_closes_clients_and_frees_the_port(self):
        with live() as c:
            first = StemistaBridge.StemistaBridge(c, port=0)
            port = first.listening_port
            cl = Client(port)
            self.assertTrue(cl.ask({"id": 1, "cmd": "hello"})["ok"])
            first.disconnect()
            self.assertIsNone(cl.receive())  # EOF now, not after RECV_TIMEOUT
            cl.close()
            with bridge(c, port=port) as second, client(second.listening_port) as again:
                self.assertEqual(second.listening_port, port)
                self.assertTrue(again.ask({"id": 2, "cmd": "hello"})["ok"])
        self.assertTrue(any("listening on 127.0.0.1:{}".format(port) in m for m in c.log), c.log)
        self.assertIn(BRIDGE_NAME + " stopped", c.log)

    def test_a_busy_port_is_logged_and_the_surface_still_loads(self):
        with live() as c, bridge(c) as first:
            second = StemistaBridge.StemistaBridge(c, port=first.listening_port)
            self.assertIsNone(second.listening_port)
            second.disconnect()
        self.assertTrue(any("cannot listen on 127.0.0.1:{}".format(first.listening_port) in m for m in c.log), c.log)

    def test_the_default_port_is_9881_and_the_tests_never_use_it(self):
        self.assertEqual(StemistaBridge.DEFAULT_PORT, 9881)
        with live() as c, bridge(c) as b:
            self.assertNotIn(b.listening_port, (9878, 9879, 9881))

    def test_the_fake_live_refuses_the_lom_off_its_main_thread(self):
        with self.assertRaises(AssertionError):
            with live() as c:
                with self.assertRaises(AssertionError):
                    c.set.tracks


class ConcurrencyTest(BridgeCase):
    def test_hello_and_live_from_another_connection_run_between_the_ticks_of_an_apply(self):
        plan = self.plan([self.stem("A"), self.stem("B"), self.stem("C"), self.stem("D")])
        with mock.patch.object(StemistaBridge, "TICK_SECONDS", 0), live() as c, bridge(c) as b, \
                client(b.listening_port) as applier, client(b.listening_port) as other:
            reached, go = gate(c, "clip", 2)
            applier.send({"id": 1, "cmd": "apply", "plan": plan})
            self.assertTrue(reached.wait(5))
            other.send({"id": 2, "cmd": "hello"})
            self.assertTrue(c.main.wait_queued(1))  # hello's read waits behind clip 2, ahead of the apply's next tick
            go.set()
            hello = other.receive()
            state = other.ask({"id": 3, "cmd": "live"})
            applied = applier.receive()
        self.assertTrue(hello["ok"] and state["ok"])
        self.assertEqual(applied, {"id": 1, "ok": True, "tracks": 4, "clips": 4, "locators": 0, "unwarped": 0})
        made = [i for i, entry in enumerate(c.main.trace) if entry[0] == "create_audio_clip"]
        read = c.main.trace.index(("read version",))
        self.assertLess(made[1], read)
        self.assertLess(read, made[2])

    def test_live_during_an_apply_reads_the_set_between_its_ticks(self):
        plan = self.plan([self.stem("A"), self.stem("B", startBeat=32)])
        with mock.patch.object(StemistaBridge, "TICK_SECONDS", 0), live() as c, bridge(c) as b, \
                client(b.listening_port) as applier, client(b.listening_port) as other:
            reached, go = gate(c, "track", 2)
            applier.send({"id": 1, "cmd": "apply", "plan": plan})
            self.assertTrue(reached.wait(5))
            other.send({"id": 2, "cmd": "live"})
            self.assertTrue(c.main.wait_queued(1))
            go.set()
            mid = other.receive()
            applier.receive()
            end = other.ask({"id": 3, "cmd": "live"})
        self.assertEqual((mid["lastClipEnd"], end["lastClipEnd"]), (32.0, 64.0))

    def test_a_second_apply_while_one_runs_is_busy_and_changes_nothing(self):
        with live() as c, bridge(c) as b, client(b.listening_port) as first, client(b.listening_port) as second:
            reached, go = gate(c, "clip", 1)
            first.send({"id": 1, "cmd": "apply", "plan": self.plan()})
            self.assertTrue(reached.wait(5))
            busy = second.ask({"id": 2, "cmd": "apply", "plan": self.plan([self.stem("OTHER")])})
            go.set()
            self.assertTrue(first.receive()["ok"])
            after = c.look(names)
            again = second.ask({"id": 3, "cmd": "apply", "plan": self.plan([self.stem("OTHER")])})
        self.assertEqual(busy, {"id": 2, "ok": False, "error": "busy", "tracks": 0, "clips": 0, "locators": 0, "unwarped": 0})
        self.assertEqual(after, ["VOCALS · Song"])
        self.assertTrue(again["ok"])

    def test_many_clients_at_once_each_get_their_own_replies(self):
        import threading
        with live() as c, bridge(c) as b:
            replies, errors = {}, []

            def ask(n):
                try:
                    with client(b.listening_port) as cl:
                        replies[n] = [cl.ask({"id": "{}-{}".format(n, i), "cmd": ("hello", "live")[i % 2]})["id"] for i in range(10)]
                except Exception as e:
                    errors.append(e)

            threads = [threading.Thread(target=ask, args=(n,)) for n in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(10)
        self.assertEqual(errors, [])
        self.assertEqual(replies, {n: ["{}-{}".format(n, i) for i in range(10)] for n in range(8)})

    def test_a_stalled_apply_times_out_takes_its_half_track_back_and_ends_its_undo_step(self):
        plan = self.plan([self.stem("A"), self.stem("B")])
        with mock.patch.object(StemistaBridge, "MAIN_THREAD_TIMEOUT", 0.3), live() as c, bridge(c) as b, client(b.listening_port) as cl:
            reached, go = gate(c, "clip", 2)
            reply = cl.ask({"id": 1, "cmd": "apply", "plan": plan})
            go.set()
            c.look()  # the tick that was stuck, then the one that finds the job abandoned
            c.look()
            after = c.look(names)
            again = cl.ask({"id": 2, "cmd": "apply", "plan": self.plan([self.stem("C")])})
        self.assertEqual(reply, {"id": 1, "ok": False, "error": "timeout", "tracks": 1, "clips": 1, "locators": 0, "unwarped": 0})
        self.assertEqual(after, ["A"])  # B, stuck with its clip half made, was taken back
        self.assertEqual(undo_calls(c.main.trace), ["begin_undo_step", "end_undo_step"] * 2)
        self.assertTrue(again["ok"])


if __name__ == "__main__":
    unittest.main()
