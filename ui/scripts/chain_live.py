"""The fake Live of the bridge's tests for npm run e2e:plugin (ui/scripts/e2e-plugin.mjs).

The set is serve_fake_live's DEMO: 122 BPM, Scale Mode on in A minor, a Drums track with a clip at
bar 1, a selected Keys track, an empty Pads track and an Intro locator. The real StemistaBridge
listens inside it on an ephemeral port (never Live's 9881). Prints {"listening": port} once it does,
then answers each line on stdin: "dump" prints the set as Live holds it now (tempo, Scale, every
track with its mute and Arrangement clips, the scenes and the locators) as one line of JSON. EOF or
"quit" stops it.

    python3 -B chain_live.py
"""
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "plugin", "bridge", "tests"))
sys.path.insert(0, os.path.join(HERE, "..", "..", "plugin", "bridge"))

import fake_live  # noqa: E402
import serve_fake_live  # noqa: E402


def dump(song):
    return {
        "tempo": song.tempo,
        "root": song.root_note,
        "scale": song.scale_name,
        "tracks": [
            {
                "name": t.name,
                "mute": t.mute,
                "clips": [{"name": c.name, "startBeat": round(c.start_time, 6), "endBeat": round(c.end_time, 6),
                           "file": getattr(c, "file_path", None)} for c in t.arrangement_clips],
            }
            for t in song.tracks
        ],
        "scenes": [s.name for s in song.scenes],
        "cues": [{"beat": c.time, "name": c.name} for c in song.cue_points],
    }


def main():
    with tempfile.TemporaryDirectory() as folder, fake_live.live(**serve_fake_live.demo(folder)) as c, fake_live.bridge(c) as b:
        print(json.dumps({"listening": b.listening_port}), flush=True)
        for line in sys.stdin:
            command = line.strip()
            if command == "quit":
                break
            if command == "dump":
                print(json.dumps(c.look(dump)), flush=True)


if __name__ == "__main__":
    main()
