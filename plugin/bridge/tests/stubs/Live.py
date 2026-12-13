"""Stand-in for Live's `Live` module: Application.get_application() returns the app a test set, and
Clip.WarpMarker is the marker that Clip.add_warp_marker takes (Live's MxDCore builds one from the
dict Max sends, as Live.Clip.WarpMarker(beat_time=..., sample_time=...))."""


class Application:
    current = None

    @staticmethod
    def get_application():
        return Application.current


class _WarpMarker:
    def __init__(self, beat_time, sample_time):
        self.beat_time = beat_time
        self.sample_time = sample_time


class Clip:
    WarpMarker = _WarpMarker
