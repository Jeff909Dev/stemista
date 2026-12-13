"""Where the song lands in Live: Live's clip ends and playhead carry float noise around bar lines."""

import pytest

from stemista_engine.models import BridgeLive
from stemista_engine.send import start_beat


def live(**kw) -> BridgeLive:
    base = dict(tempo=124, sig=(4, 4), playing=False, song_time=0, root_note=0, scale_name="Minor",
                scale_mode=False, last_clip_end=0)
    return BridgeLive(**{**base, **kw})


@pytest.mark.parametrize("end,expected", [(0, 0.0), (172.000006, 172.0), (171.999994, 172.0), (172.01, 176.0), (170.5, 172.0)])
def test_after_last_rounds_up_to_a_bar_without_float_noise(end, expected):
    assert start_beat("afterLast", live(last_clip_end=end), 0.0) == expected


@pytest.mark.parametrize("t,expected", [(63.99999, 64.0), (64.0, 64.0), (66.5, 64.0), (63.5, 60.0)])
def test_playhead_rounds_down_to_a_bar_without_float_noise(t, expected):
    assert start_beat("playhead", live(song_time=t), 0.0) == expected


def test_a_pickup_before_beat_0_moves_later_by_whole_bars():
    assert start_beat("bar1", live(), -4.0) == 4.0
