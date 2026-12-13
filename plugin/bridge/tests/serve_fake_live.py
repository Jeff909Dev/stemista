"""StemistaBridge on the fake Live of these tests, on an ephemeral port, for runs that need a real
socket: npm run bridge:e2e:fake (e2e.py) and the engine's own tests, never Live's 9881.

The set is DEMO: 122 BPM, Scale Mode on in A minor, a Drums track with an 8-bar clip at bar 1, a
Keys track that is selected, an empty Pads track, two empty scenes and an Intro locator at bar 1.

Writes the port to port_file once the bridge listens, then serves for at most the given seconds
(the caller kills it sooner): python3 -B serve_fake_live.py <port_file> <seconds>
"""
import os
import sys
import tempfile
import time

import fake_live


def demo(folder):
    """The keyword arguments of fake_live.live() for DEMO, its WAV written to folder."""
    loop = fake_live.write_wav(os.path.join(folder, "drum loop.wav"), 32, bpm=122.0)
    return dict(tempo=122.0, scale=(9, "Minor", True), selected=1, cues=[(0.0, "Intro")],
                tracks=[fake_live.track("Drums", clips=[(loop, 0, "drum loop")]), fake_live.track("Keys"), fake_live.track("Pads")])


def main():
    port_file, seconds = sys.argv[1], float(sys.argv[2])
    with tempfile.TemporaryDirectory() as folder, fake_live.live(**demo(folder)) as c, fake_live.bridge(c) as b:
        with open(port_file + ".tmp", "w") as f:
            f.write(str(b.listening_port))
        os.replace(port_file + ".tmp", port_file)
        time.sleep(seconds)


if __name__ == "__main__":
    main()
