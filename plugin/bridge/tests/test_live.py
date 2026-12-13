"""live: what the engine reads of Live (BridgeLive), and the nearest Live color of a lane's hex."""
import re
import os
import unittest

from fake_live import Folder, StemistaBridge, bridge, client, live, track

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACT = os.path.join(HERE, "..", "..", "..", "shared", "contract.ts")


class LiveTest(Folder):
    def ask(self, **song):
        with live(**song) as c, bridge(c) as b, client(b.listening_port) as cl:
            reply = cl.ask({"id": 9, "cmd": "live"})
            writes = list(c.main.trace)
        self.assertEqual(writes, [])  # live only reads
        return reply

    def test_live_reports_tempo_signature_transport_and_live_12s_scale(self):
        reply = self.ask(tempo=124.5, sig=(3, 4), playing=True, playhead=33.25, scale=(9, "Minor", True))
        self.assertEqual(reply, {"id": 9, "ok": True, "tempo": 124.5, "sig": [3, 4], "playing": True, "songTime": 33.25,
                                 "rootNote": 9, "scaleName": "Minor", "scaleMode": True, "lastClipEnd": 0.0})

    def test_scale_mode_off_still_reports_the_scale_live_has(self):
        reply = self.ask(scale=(2, "Dorian", False))
        self.assertEqual((reply["rootNote"], reply["scaleName"], reply["scaleMode"]), (2, "Dorian", False))

    def test_a_live_without_scale_mode_reports_c_and_scale_mode_off(self):
        reply = self.ask(scale=None)
        self.assertEqual((reply["rootNote"], reply["scaleName"], reply["scaleMode"]), (0, "", False))

    def test_last_clip_end_is_where_the_last_arrangement_clip_ends(self):
        loop, long = self.wav("loop.wav", 4), self.wav("long.wav", 120)  # Live reads the 4 beats as a bar, loads the 120 unwarped
        tracks = [
            track("Drums", clips=[(loop, 0, "a"), (loop, 64, "b")]),
            track("Bass", clips=[(long, 8, "c")]),  # 8 + 120 = 128, the last end though not the last start
            track("Group", foldable=True),
            track("Keys", slots=[(0, long, "session clips are not in the Arrangement")]),
        ]
        self.assertEqual(self.ask(tracks=tracks)["lastClipEnd"], 128.0)

    def test_last_clip_end_is_0_for_a_set_without_arrangement_clips(self):
        self.assertEqual(self.ask(tracks=[track("Empty")])["lastClipEnd"], 0.0)

    def test_live_is_json_with_the_types_of_bridge_live(self):
        reply = self.ask(tempo=120, sig=(4, 4))
        self.assertIsInstance(reply["tempo"], float)
        self.assertTrue(all(isinstance(n, int) for n in reply["sig"]))
        self.assertIsInstance(reply["playing"], bool)
        self.assertIsInstance(reply["scaleMode"], bool)
        self.assertIsInstance(reply["lastClipEnd"], float)


class ColorTest(unittest.TestCase):
    """The palette is Live's color chooser, by color_index; the nearest is in OKLab."""

    def test_every_palette_color_is_its_own_nearest(self):
        for index, rgb in enumerate(StemistaBridge.LIVE_PALETTE):
            with self.subTest(index=index):
                self.assertEqual(StemistaBridge.nearest_color_index(rgb), index)

    def test_the_family_goldens(self):
        # The same cases as nearestLiveColor's tests in the plugin this palette comes from.
        cases = {0xFF94A6: 0, 0xFFFFFF: 13, 0xFF3636: 14, 0x1A2F96: 64, 0x3C3C3C: 69, 0x000000: 69, 0xFE95A7: 0}
        for rgb, index in cases.items():
            with self.subTest(rgb="#{:06x}".format(rgb)):
                self.assertEqual(StemistaBridge.nearest_color_index(rgb), index)

    def test_the_lane_colors_of_the_contract_land_on_the_swatch_nearest_their_hue(self):
        with open(CONTRACT, encoding="utf-8") as f:
            block = re.search(r"STEM_COLORS[^{]*\{([^}]*)\}", f.read()).group(1)
        colors = dict(re.findall(r'(\w+): "#([0-9a-f]{6})"', block))
        picked = {stem: StemistaBridge.nearest_color_index(int(hex6, 16)) for stem, hex6 in colors.items()}
        self.assertEqual(sorted(picked), ["bass", "drums", "guitar", "other", "piano", "vocals"])
        self.assertEqual(len(StemistaBridge.LIVE_PALETTE), 70)
        # Six lanes, six swatches: no two stems look alike in Live.
        self.assertEqual(len(set(picked.values())), 6, picked)
        for stem, index in picked.items():
            with self.subTest(stem=stem):
                lane = StemistaBridge._oklab(int(colors[stem], 16))
                swatch = StemistaBridge._oklab(StemistaBridge.LIVE_PALETTE[index])
                # Within the distance of two neighbouring swatches (0.118 in OKLab).
                self.assertLess(sum((a - b) ** 2 for a, b in zip(lane, swatch)) ** 0.5, 0.12)


if __name__ == "__main__":
    unittest.main()
