#!/usr/bin/env python3
"""npm run bridge:e2e:fake: drives StemistaBridge over TCP the way stemista-engine does.

By default (--fake) it starts tests/serve_fake_live.py, the fake Live of the bridge tests behind a
real socket on an ephemeral port, never Live's 9881, and runs everything there with its WAVs in a
temporary folder:

1. hello, which must name StemistaBridge with this checkout's BRIDGE_VERSION and protocol 1;
2. live, whose fields must have BridgeLive's types;
3. an Arrangement apply after the set's last clip, rounded up to a bar, right after the selected
   track: three "print" stems pinned (FULL MIX muted), one "warp" stem with a marker per beat of
   a hand-played source drifting around 123.6 BPM, two locators and, in the fake only, the tempo;
   meanwhile live on a second connection, which must answer;
4. live again: lastClipEnd must be where the new clips end, the tempo the plan's;
5. a Session apply: a new scene with a pinned stem and a warp stem;
6. an apply whose file is missing, which must be a bad request that writes nothing.

--live runs the same against the bridge inside the open Live on 127.0.0.1:9881. It shows what it
found and what it will add, and writes nothing until you type yes in the terminal. It never sets
Live's tempo. Its WAVs go to ~/Music/Stemista/Bridge e2e/<time>/, which stay: the set points at
them. Cmd+Z in Live undoes each apply. Run it on a set you can throw away.

It prints one ok or FAIL line per check and exits 0 only when every check passes.
"""
import array
import ast
import json
import math
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import wave

HOST = "127.0.0.1"
PORT = 9881  # Live's StemistaBridge: only --live talks to it
HERE = os.path.dirname(os.path.abspath(__file__))
LIVE_ROOT = os.path.join(os.path.expanduser("~/Music"), "Stemista", "Bridge e2e")
TIMEOUT = 600.0  # an apply keeps its connection waiting this long at most
FAKE_TEMPO = 124.0  # the tempo the fake run sets first; --live keeps Live's
SOURCE_BPM = 123.6  # the warp stem's source, drifting +-0.5 BPM
TITLE = "Bridge e2e"
USAGE = "usage: e2e.py [--fake | --live]"


def bridge_constants(*names):
    """The values the bridge of this checkout gives these constants. The bridge only imports
    inside Live, so they are read off its source."""
    path = os.path.join(HERE, "StemistaBridge", "__init__.py")
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), path)
    found = {target.id: ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
             for target in node.targets if isinstance(target, ast.Name) and target.id in names}
    return tuple(found[name] for name in names)


NAME, VERSION, PROTOCOL = bridge_constants("NAME", "BRIDGE_VERSION", "PROTOCOL_VERSION")


def mode(args):
    """"fake" or "live" from the command line, None for anything else."""
    if args in ([], ["--fake"]):
        return "fake"
    if args == ["--live"]:
        return "live"
    return None


def main():
    chosen = mode(sys.argv[1:])
    if chosen is None:
        print(USAGE)
        sys.exit(2)
    if chosen == "fake":
        sys.exit(run_fake(print))
    sys.exit(run(HOST, PORT, print, ask=ask_tty, root=os.path.join(LIVE_ROOT, time.strftime("%Y%m%d-%H%M%S")), fake=False))


def run_fake(out, seconds=300):
    """Everything, writes included, against serve_fake_live.py in its own process."""
    with tempfile.TemporaryDirectory() as tmp:
        port_file = os.path.join(tmp, "port")
        server = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "tests", "serve_fake_live.py"), port_file, str(seconds)])
        try:
            deadline = time.monotonic() + 15
            while not os.path.exists(port_file):
                if time.monotonic() > deadline or server.poll() is not None:
                    out("The fake Live did not start")
                    return 1
                time.sleep(0.05)
            with open(port_file) as f:
                port = int(f.read())
            out("Fake Live on {}:{}".format(HOST, port))
            return run(HOST, port, out, ask=lambda prompt: "yes", root=os.path.join(tmp, "wavs"), fake=True)
        finally:
            server.kill()
            server.wait()


def run(host, port, out, ask, root, fake):
    """The e2e against the bridge on host:port. ask(prompt) returns the answer, or None without a
    terminal; with fake it is never asked and the plan sets the tempo. Returns the exit code."""
    try:
        conn, other = Connection(host, port), Connection(host, port)
    except OSError as e:
        out("Nobody answers on {}:{} ({}). Run npm run bridge:install, restart Live and pick {} as a Control Surface.".format(host, port, e, NAME))
        return 1
    with conn, other:
        checks = Checks(out)
        hello = conn.request("hello")
        if not hello.get("ok") or hello.get("name") != NAME or hello.get("version") != VERSION or hello.get("protocol") != PROTOCOL:
            out("Refusing: this needs {} {} with protocol {} and {}:{} answered {}".format(NAME, VERSION, PROTOCOL, host, port, json.dumps(hello)))
            return 1
        out("Live {}, {} {}, protocol {}".format(hello["live"], hello["name"], hello["version"], hello["protocol"]))
        state = conn.request("live")
        check_live(checks, state)
        if not state.get("ok"):
            return 1
        out("Live at {:g} BPM, {}/{}, {}, playhead at beat {:g}, scale {} {} ({}), last clip ends at beat {:g}".format(
            state["tempo"], state["sig"][0], state["sig"][1], "playing" if state["playing"] else "stopped", state["songTime"],
            state["rootNote"], state["scaleName"], "on" if state["scaleMode"] else "off", state["lastClipEnd"]))

        bpm = FAKE_TEMPO if fake else state["tempo"]
        start = 4.0 * math.ceil(state["lastClipEnd"] / 4.0)
        folder = root
        arrangement, files = arrangement_plan(folder, bpm, start, tempo=FAKE_TEMPO if fake else None)
        session, more = session_plan(folder, bpm)
        out("")
        out("The Arrangement apply adds {} audio tracks after the selected one ({}) from beat {:g} (bar {:g}), and locators at beats {}.".format(
            len(arrangement["tracks"]), ", ".join(t["name"] for t in arrangement["tracks"]), start, start / 4 + 1,
            ", ".join("{:g}".format(l["beat"]) for l in arrangement["locators"])))
        out("The Session apply adds a scene {!r} at the end and {} tracks after the last one.".format(session["sceneName"], len(session["tracks"])))
        out("{}The WAVs go to {}".format("It sets the tempo to {:g} first. ".format(FAKE_TEMPO) if fake else "It leaves Live's tempo alone. ", folder))
        if not fake:
            answer = ask("Type yes to write to this Live set: ")
            if answer is None:
                out("Nothing written: this needs a terminal to ask you first.")
                return 1
            if answer.strip() != "yes":
                out("Nothing written.")
                return 1
        os.makedirs(folder, exist_ok=True)
        rate = 8000 if fake else 48000
        lengths = {}
        for path, write in files + more:
            lengths[path] = write(path, rate)
        for plan in (arrangement, session):
            for planned in plan["tracks"]:
                planned["lengthBeats"] = lengths[planned["file"]]
        out("Wrote {} WAVs".format(len(lengths)))

        out("")
        reply, during = applied_while_reading(conn, other, arrangement)
        out("apply to the Arrangement: {}".format(json.dumps(reply)))
        checks.expect("arrangement", reply, ok=True, tracks=len(arrangement["tracks"]), clips=len(arrangement["tracks"]),
                      locators=len(arrangement["locators"]), unwarped=0)
        checks.check("live on another connection answers during the apply", during.get("ok") is True, json.dumps(during))
        after = conn.request("live")
        end = max(t["startBeat"] + t["lengthBeats"] for t in arrangement["tracks"])
        checks.check("lastClipEnd is {:g}, where the new clips end".format(end), abs(after.get("lastClipEnd", -1) - end) < 1e-3,
                     "it is {}".format(after.get("lastClipEnd")))
        if fake:
            checks.check("the tempo is {:g}".format(FAKE_TEMPO), after.get("tempo") == FAKE_TEMPO, "it is {}".format(after.get("tempo")))

        out("")
        reply = conn.request("apply", plan=session)
        out("apply to the Session: {}".format(json.dumps(reply)))
        checks.expect("session", reply, ok=True, tracks=len(session["tracks"]), clips=len(session["tracks"]), locators=0, unwarped=0)

        out("")
        broken = dict(session, tracks=[dict(session["tracks"][0], file=os.path.join(folder, "missing.wav"))])
        reply = conn.request("apply", plan=broken)
        out("apply of a missing file: {}".format(json.dumps(reply)))
        checks.check("a missing file is a bad request", reply.get("ok") is False and str(reply.get("error", "")).startswith("bad request: "),
                     json.dumps(reply))
        checks.expect("the bad request", reply, tracks=0, clips=0, locators=0, unwarped=0)
        last = conn.request("live")
        checks.check("lastClipEnd is still {:g}".format(end), abs(last.get("lastClipEnd", -1) - end) < 1e-3, json.dumps(last))
        out("")
        out("{} of {} checks failed".format(checks.failed, checks.count) if checks.failed else "All {} checks passed".format(checks.count))
        if not fake:
            out("Cmd+Z in Live undoes each apply. The WAVs stay in {}".format(folder))
        return 1 if checks.failed else 0


def check_live(checks, state):
    def number(value):
        return isinstance(value, (int, float)) and not isinstance(value, bool)

    checks.check("live answers", state.get("ok") is True, json.dumps(state))
    if state.get("ok") is not True:
        return
    sig = state.get("sig")
    checks.check("live has BridgeLive's types", number(state.get("tempo")) and isinstance(sig, list) and len(sig) == 2
                 and all(isinstance(n, int) for n in sig) and isinstance(state.get("playing"), bool) and number(state.get("songTime"))
                 and isinstance(state.get("rootNote"), int) and 0 <= state["rootNote"] <= 11 and isinstance(state.get("scaleName"), str)
                 and isinstance(state.get("scaleMode"), bool) and number(state.get("lastClipEnd")) and state["lastClipEnd"] >= 0,
                 json.dumps(state))


def applied_while_reading(conn, other, plan):
    """Sends the apply on conn and live on other while it runs: (apply's reply, live's reply)."""
    box = {}
    sender = threading.Thread(target=lambda: box.update(reply=conn.request("apply", plan=plan)))
    sender.daemon = True
    sender.start()
    during = other.request("live")
    sender.join(TIMEOUT)
    if "reply" not in box:
        raise ConnectionError("no reply to apply")
    return box["reply"], during


# -- plans and their WAVs ------------------------------------------------------------------------


def stem(name, color, path, start, warp="pin", markers=None, muted=False):
    return {"name": "{} · {}".format(name, TITLE), "color": color, "file": path, "muted": muted, "startBeat": start,
            "lengthBeats": None, "warp": warp, "markers": markers}


def arrangement_plan(folder, bpm, start, tempo):
    """The Arrangement plan from `start`, and its WAVs as (path, write(path, rate) -> lengthBeats).
    lengthBeats is filled in once the WAVs are written, from their frames."""
    vocals, drums, full, bass = (os.path.join(folder, n + ".wav") for n in ("vocals", "drums", "full mix", "bass"))
    times = source_beats(66, first=-0.2)  # beat 0 falls 0.2 s before the file: the engine sends the beats inside it
    markers = [[float(k), t] for k, t in enumerate(times) if t >= 0]
    plan = {
        "target": "arrangement", "tempo": tempo, "atSelected": True, "sceneName": None,
        "tracks": [stem("VOCALS", "#ff8fd0", vocals, start), stem("DRUMS", "#ff6b81", drums, start),
                   stem("FULL MIX", "#d8b4fe", full, start, muted=True), stem("BASS", "#8b93ff", bass, start, "markers", markers)],
        "locators": [{"beat": start, "name": "{} · bar 1".format(TITLE)}, {"beat": start + 32, "name": "{} · bar 9".format(TITLE)}],
    }
    files = [(vocals, render(bpm, 64, 880.0)), (drums, render(bpm, 64, 110.0)), (full, render(bpm, 64, 440.0)), (bass, source(times, 55.0))]
    return plan, files


def session_plan(folder, bpm):
    loop, groove = os.path.join(folder, "session vocals.wav"), os.path.join(folder, "session bass.wav")
    times = source_beats(34)
    plan = {"target": "session", "tempo": None, "atSelected": False, "sceneName": TITLE, "locators": [],
            "tracks": [stem("VOCALS", "#ff8fd0", loop, 0), stem("BASS", "#8b93ff", groove, 0, "markers", [[float(k), t] for k, t in enumerate(times)])]}
    return plan, [(loop, render(bpm, 32, 660.0)), (groove, source(times, 55.0))]


def source_beats(count, first=0.0):
    """Beat k's time in seconds in a hand-played source: SOURCE_BPM drifting +-0.5 over 16 bars."""
    times, t = [], first
    for k in range(count):
        times.append(t)
        t += 60.0 / (SOURCE_BPM + 0.5 * math.sin(2 * math.pi * k / 64.0))
    return times


def render(bpm, beats, pitch):
    """A "print" render: a click on every beat at bpm, louder on the downbeats, `beats` long."""
    def write(path, rate):
        frames = write_clicks(path, [k * 60.0 / bpm for k in range(beats)], beats * 60.0 / bpm, rate, pitch)
        return frames / float(rate) * bpm / 60.0
    return write


def source(times, pitch):
    """A "warp" source: a click on each of its beats, a quarter second of tail after the last one.
    Its length in beats is where its end lands by the markers, at the last segment's tempo."""
    def write(path, rate):
        inside = [t for t in times if t >= 0]
        frames = write_clicks(path, inside, inside[-1] + 0.25, rate, pitch)
        beats = [k for k, t in enumerate(times) if t >= 0]
        return beats[-1] + (frames / float(rate) - inside[-1]) / (inside[-1] - inside[-2])
    return write


def write_clicks(path, onsets, seconds, rate, pitch):
    """A mono 16-bit WAV of `seconds` with a 30 ms tone burst at each onset. Returns its frames."""
    frames = int(round(seconds * rate))
    samples = array.array("h", bytes(2 * frames))
    for i, onset in enumerate(onsets):
        at = int(round(onset * rate))
        gain = 0.8 if i % 4 == 0 else 0.4
        for n in range(min(int(0.03 * rate), frames - at)):
            samples[at + n] = int(32767 * gain * math.sin(2 * math.pi * pitch * n / rate) * math.exp(-n / (0.008 * rate)))
    if sys.byteorder == "big":
        samples.byteswap()
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(samples.tobytes())
    return frames


# -- the socket -------------------------------------------------------------------------------------


class Checks:
    def __init__(self, out):
        self.out, self.count, self.failed = out, 0, 0

    def expect(self, what, reply, **want):
        for key, value in want.items():
            self.check("{} {} = {}".format(what, key, json.dumps(value)), reply.get(key) == value, "got {}".format(json.dumps(reply.get(key))))

    def check(self, what, passed, otherwise):
        self.count += 1
        if passed:
            self.out("ok    {}".format(what))
        else:
            self.failed += 1
            self.out("FAIL  {}: {}".format(what, otherwise))


class Connection:
    """One JSON request per line, one reply per line."""

    def __init__(self, host, port):
        self.sock = socket.create_connection((host, port), timeout=TIMEOUT)
        self.reader = self.sock.makefile("rb")
        self.next_id = 0
        self.lock = threading.Lock()

    def request(self, cmd, **fields):
        with self.lock:
            self.next_id += 1
            message = dict(fields, id=self.next_id, cmd=cmd)
            self.sock.sendall(json.dumps(message, ensure_ascii=False).encode("utf-8") + b"\n")
            line = self.reader.readline()
        if not line:
            raise ConnectionError("the bridge closed the connection")
        reply = json.loads(line.decode("utf-8"))
        if reply.get("id") != message["id"]:
            raise ConnectionError("the reply to {} came back with id {}".format(message["id"], reply.get("id")))
        return reply

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.reader.close()
        self.sock.close()


def ask_tty(prompt, path="/dev/tty"):
    """Asks on the terminal itself, so a pipe cannot answer yes. Unbuffered bytes: a buffered "r+"
    needs a seekable file, and a terminal is not one."""
    try:
        with open(path, "r+b", buffering=0) as tty:
            tty.write(prompt.encode())
            return tty.readline().decode()
    except OSError:
        return None


if __name__ == "__main__":
    main()
