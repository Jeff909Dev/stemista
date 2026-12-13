"""A fake Live for the bridge tests: the LOM objects StemistaBridge touches, owned by a fake main thread.

Adapted from the family's arrangement bridge tests (0.8.3), whose fake modelled what Live 12.3.2
did with that bridge's files in real sends.

Reading or writing any public attribute of a fake LOM object off that thread raises, because in
Live it can crash. Each such access also lands in MainThread.violations, so a test still sees one
that the bridge caught and swallowed. Every write lands in MainThread.trace, in order.

The fakes keep to what is confirmed about Live: arrangement start_time is read-only,
create_audio_track and create_scene return nothing the bridge may rely on, add_warp_marker takes a
Live.Clip.WarpMarker whose sample_time is in seconds, set_or_delete_cue toggles a locator under
the playhead, which a running transport has already carried further, song.view.selected_track is
read-write, and an audio clip is what Live 12.3.2 made of that bridge's files (Clip).

Each task the main thread runs is one of Live's ticks. By default the fake also models the two
readings of failed locators seen in Live 12.3.2 ("no locator appeared at beat 0.0"), and each
can be turned off on its own:
- playhead_lag: a write to current_song_time lands when the tick ends, so reading it and
  set_or_delete_cue in the same tick still see the old position;
- cue_lag: set_or_delete_cue changes the locators at once, but cue_points shows the change only
  from the next tick.
"""
import contextlib
import json
import math
import os
import queue
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE_DIR = os.path.dirname(HERE)
sys.path[:0] = [os.path.join(HERE, "stubs"), BRIDGE_DIR]

import Live  # noqa: E402  (the stub)
import StemistaBridge  # noqa: E402  (the bridge, as Live imports it: by its folder's name)

BRIDGE_NAME = "StemistaBridge"


class MainThread:
    """Live's main thread: runs the tasks that schedule_message queued, in order."""

    def __init__(self):
        self.violations = []
        self.trace = []
        self.errors = []
        self.tick_end = None  # called on this thread after every task, as the tick ends
        self._tasks = queue.Queue()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def post(self, task):
        self._tasks.put(task)

    def call(self, fn):
        """Runs fn on this thread and returns its result: how a test looks at the set."""
        box = queue.Queue(maxsize=1)

        def task():
            try:
                box.put((True, fn()))
            except Exception as e:
                box.put((False, e))

        self.post(task)
        ok, value = box.get(timeout=5)
        if not ok:
            raise value
        return value

    def wait_queued(self, n, timeout=5):
        """True once n tasks wait for this thread, as while it is stuck in one."""
        deadline = time.monotonic() + timeout
        while self._tasks.qsize() < n:
            if time.monotonic() > deadline:
                return False
            time.sleep(0.005)
        return True

    def stop(self):
        self._tasks.put(None)
        self.thread.join()

    def _run(self):
        for task in iter(self._tasks.get, None):
            try:
                task()
            except Exception as e:  # Live's TaskGroup logs a failing task and carries on
                self.errors.append(e)
            if self.tick_end is not None:
                self.tick_end()


class Lom:
    """A fake LOM object. Public attributes, methods included, belong to the main thread."""

    def __init__(self, main, **public):
        object.__setattr__(self, "_main", main)
        for name, value in public.items():
            object.__setattr__(self, name, value)

    def __getattribute__(self, name):
        if not name.startswith("_"):
            object.__getattribute__(self, "_check")("read", name)
        return object.__getattribute__(self, name)

    def __setattr__(self, name, value):
        if name.startswith("_"):
            object.__setattr__(self, name, value)
            return
        self._check("write", name)
        object.__setattr__(self, name, value)  # a read-only property raises AttributeError here
        self._main.trace.append(("set", type(self).__name__, name, value))

    def _check(self, what, name):
        main = object.__getattribute__(self, "_main")
        if threading.current_thread() is not main.thread:
            message = "LOM {} of {}.{} off Live's main thread".format(what, type(self).__name__, name)
            main.violations.append(message)
            raise AssertionError(message)


class App(Lom):
    def __init__(self, main, version):
        Lom.__init__(self, main)
        self._version = version

    def get_major_version(self):
        self._main.trace.append(("read version",))
        return self._version[0]

    def get_minor_version(self):
        return self._version[1]

    def get_bugfix_version(self):
        return self._version[2]


class CuePoint(Lom):
    def __init__(self, main, time, name=""):
        Lom.__init__(self, main, name=name)
        self._time = time

    time = property(lambda self: self._time)


class Scene(Lom):
    def __init__(self, main, name=""):
        Lom.__init__(self, main, name=name)


HIDDEN_MARKER = 1 / 32.0  # beats past the last warp marker Live shows, where its hidden one sits
LOOP_BARS = (1, 2, 4, 8, 16)


def loop_bars(seconds, tempo):
    """How many bars Live takes a sample for when it loads it: the loop of 1, 2, 4, 8 or 16 bars
    whose tempo is nearest the song's. None for a sample longer than 16 bars by more than a factor
    of sqrt(2), which Live loads unwarped.

    A stand-in fitted to what Live 12.3.2 did, not Live's own rule: a 14-bar file got its end
    marker at beat 64 and a 6-bar one at beat 32, 32- to 48-bar files loaded with warping off, and a
    2.1265 s crash at 126 BPM was read as 1 bar."""
    beats = seconds * tempo / 60.0
    if beats > 4 * LOOP_BARS[-1] * math.sqrt(2):
        return None
    return min(LOOP_BARS, key=lambda bars: abs(math.log(4.0 * bars / beats)))


def wav_length(path):
    """(frames, sample rate) from a WAV's header: its fmt and data chunks, whatever the sample
    format, 32-bit float included, which the wave module refuses."""
    with open(path, "rb") as f:
        if f.read(12)[8:] != b"WAVE":
            raise ValueError("not a WAV: " + path)
        rate = align = None
        while True:
            head = f.read(8)
            if len(head) < 8:
                raise ValueError("no data chunk: " + path)
            size = struct.unpack("<I", head[4:])[0]
            if head[:4] == b"data" and align:
                return size // align, rate
            chunk = f.read(size + (size & 1))
            if head[:4] == b"fmt ":
                rate, _, align = struct.unpack_from("<IIH", chunk, 4)


class Clip(Lom):
    """An audio clip as Live 12.3 makes it from a file.

    A short file is a loop (loop_bars): warped and looping, with a warp marker on its first sample
    at beat 0 and one of Live's own on its last sample at Live's guess, and that guess as the clip's
    length. A long file is unwarped, as long as it plays at the song's tempo. warp_markers ends with
    a hidden marker HIDDEN_MARKER beats past the last one, at the tempo of the last segment, as in
    the WarpMarkers of a saved set.

    A new warp marker goes after every marker at or before its sample time, and it has to sit
    strictly between its two neighbours, in sample time and in beat time. Otherwise it raises what
    Live raised for a marker on the file's last sample: "Warp marker beat time is ahead of left
    adjacent marker's beat time." when Live's own marker there sits at a later beat, and "Segment
    length out of range." when a segment would be empty. move_warp_marker keeps the marker's sample
    time and checks its new beat the same way. Neither moves the clip's region: the start and end
    markers stay where they are, in clip beats. A looping arrangement clip keeps its length in the
    arrangement whatever its loop; an unlooping one plays from its start marker to its end marker.

    Warp off makes the clip as long as its file plays at the song's tempo. Warp on again keeps it
    so: the file at the song's tempo, from one marker at beat 0, or, with Song._auto_warp, Live's
    own tempo guess: the markers _auto_warp(seconds) gives. A start marker before the file's first
    sample is refused, and unwarped audio cannot loop. start_marker and loop_start are one value
    here, and end_marker and loop_end another: Live keeps them apart only while a clip loops. These,
    the hidden marker's place in what move_warp_marker and remove_warp_marker check, and every
    message but the two above are guesses: nothing a bridge did in Live has shown them.

    Song._refused names calls that raise "refused"; Song._ignored names calls that Live takes and
    that change nothing."""

    def __init__(self, main, song, path, start=None, name=None):
        frames, rate = wav_length(path)
        Lom.__init__(self, main, name=os.path.splitext(os.path.basename(path))[0] if name is None else name)
        self._song, self._path, self._start = song, path, start
        self._frames, self._rate = frames, rate
        self._seconds = frames / float(rate)
        self._begin = 0.0  # start_marker and loop_start, in clip beats
        bars = loop_bars(self._seconds, song._tempo)
        if bars is None:
            self._unwarp()
        else:
            self._warping, self._looping = True, True
            self._markers = [(0.0, 0.0), (4.0 * bars, self._seconds)]  # (beat, seconds)
            self._tail = self._seconds / (4.0 * bars)  # seconds per beat past the last marker
            self._end = self._extent = 4.0 * bars  # end_marker and loop_end; the length in the arrangement while looping

    def _unwarp(self):
        self._warping, self._looping = False, False
        self._tail = 60.0 / self._song._tempo
        self._markers = [(0.0, 0.0)]
        self._begin = 0.0
        self._end = self._extent = self._seconds / self._tail

    def _set_warping(self, value):
        if value and not self._warping:
            self._warping = True  # as long as it was
            guess = self._song._auto_warp(self._seconds) if self._song._auto_warp else None
            if guess:
                self._markers = [(float(b), float(s)) for b, s in guess]
                (b0, s0), (b1, s1) = self._markers[-2:]
                self._tail = (s1 - s0) / (b1 - b0)
            else:
                self._markers, self._tail = [(0.0, 0.0)], 60.0 / self._song._tempo
        elif not value and self._warping:
            self._unwarp()

    def _set_looping(self, value):
        if value and not self._warping:
            raise RuntimeError("unwarped audio cannot loop")
        if value and not self._looping:
            self._extent = self._end - self._begin
        self._looping = bool(value)

    def _seconds_at(self, beat):
        """Where in the file clip beat `beat` plays, by the markers."""
        m = self._markers
        if len(m) == 1 or beat >= m[-1][0]:
            return m[-1][1] + (beat - m[-1][0]) * self._tail
        i = 0  # before the first marker, at the first segment's tempo
        while i < len(m) - 2 and m[i + 1][0] <= beat:
            i += 1
        (b0, s0), (b1, s1) = m[i], m[i + 1]
        return s0 + (beat - b0) * (s1 - s0) / (b1 - b0)

    def _set_begin(self, beat):
        beat = float(beat)
        if beat >= self._end:
            raise ValueError("the start cannot be set after the end")
        if self._warping and self._seconds_at(beat) < -1e-9:
            raise RuntimeError("the start marker cannot go before the sample's start")
        self._begin = beat

    def _set_end(self, beats):
        beats = float(beats)
        if beats <= self._begin:
            raise ValueError("the end cannot be set before the start")
        self._end = beats

    def _hidden(self):
        beat, seconds = self._markers[-1]
        return Live.Clip.WarpMarker(beat_time=beat + HIDDEN_MARKER, sample_time=seconds + HIDDEN_MARKER * self._tail)

    def _length_in_arrangement(self):
        return self._extent if self._looping else self._end - self._begin

    length = property(lambda self: self._end - self._begin)
    start_time = property(lambda self: self._start)
    end_time = property(lambda self: self._start + self._length_in_arrangement())
    warping = property(lambda self: self._warping, _set_warping)
    looping = property(lambda self: self._looping, _set_looping)
    start_marker = property(lambda self: self._begin, _set_begin)
    loop_start = property(lambda self: self._begin, _set_begin)
    end_marker = property(lambda self: self._end, _set_end)
    loop_end = property(lambda self: self._end, _set_end)
    sample_length = property(lambda self: self._frames)
    sample_rate = property(lambda self: float(self._rate))
    file_path = property(lambda self: self._path)
    warp_markers = property(lambda self: [Live.Clip.WarpMarker(beat_time=b, sample_time=s) for b, s in self._markers] + [self._hidden()])
    is_audio_clip = property(lambda self: True)

    def _call(self, name, *args):
        """Traces the call. False when it is to change nothing."""
        self._main.trace.append((name, self.name) + args)
        if name in self._song._refused:
            raise RuntimeError("refused")
        if not self._warping:
            raise RuntimeError("the clip is not warped")
        return name not in self._song._ignored

    def _place(self, at, marker):
        """Puts marker at index at of the markers, if it sits strictly between its neighbours."""
        left = self._markers[at - 1] if at > 0 else None
        right = self._markers[at] if at < len(self._markers) else None
        if left is not None and marker[0] < left[0]:
            raise RuntimeError("Warp marker beat time is ahead of left adjacent marker's beat time.")
        for a, b in ((left, marker), (marker, right)):
            if a is not None and b is not None and (b[0] - a[0] <= 0 or b[1] - a[1] <= 0):
                raise RuntimeError("Segment length out of range.")
        self._markers.insert(at, marker)
        if len(self._markers) > 1:
            (b0, s0), (b1, s1) = self._markers[-2:]
            self._tail = (s1 - s0) / (b1 - b0)

    def _index(self, beat):
        for i, (b, _) in enumerate(self._markers):
            if abs(b - beat) < 1e-9:
                return i
        raise RuntimeError("no warp marker at beat {}".format(beat))

    def add_warp_marker(self, marker):
        if not isinstance(marker, Live.Clip.WarpMarker):
            raise TypeError("add_warp_marker takes a Live.Clip.WarpMarker, not {}".format(type(marker).__name__))
        if self._call("add_warp_marker", marker.beat_time, marker.sample_time):
            self._place(sum(1 for _, s in self._markers if s <= marker.sample_time), (float(marker.beat_time), float(marker.sample_time)))

    def move_warp_marker(self, beat_time, beat_time_distance):
        if self._call("move_warp_marker", beat_time, beat_time_distance):
            at = self._index(beat_time)
            beat, seconds = self._markers.pop(at)
            try:
                self._place(at, (beat + beat_time_distance, seconds))
            except RuntimeError:
                self._markers.insert(at, (beat, seconds))
                raise

    def remove_warp_marker(self, beat_time):
        if self._call("remove_warp_marker", beat_time):
            at = self._index(beat_time)
            if len(self._markers) == 1:
                raise RuntimeError("cannot remove the only warp marker")
            del self._markers[at]  # the tempo past the last one stays the removed segment's


class ClipSlot(Lom):
    def __init__(self, main, song):
        Lom.__init__(self, main)
        self._song, self._clip = song, None

    has_clip = property(lambda self: self._clip is not None)
    clip = property(lambda self: self._clip)

    def create_audio_clip(self, path):
        if self._clip is not None:
            raise RuntimeError("the slot already has a clip")
        self._song._making_clip(path, "slot")
        self._clip = Clip(self._main, self._song, path)

    def delete_clip(self):
        self._main.trace.append(("delete_clip", "slot"))
        self._clip = None


class Track(Lom):
    def __init__(self, main, song, name, foldable=False):
        Lom.__init__(self, main, name=name, color_index=0, mute=False, solo=False)
        self._song, self._foldable = song, foldable
        self._clips, self._slots = [], []

    arrangement_clips = property(lambda self: sorted(self._clips, key=lambda c: c._start))
    clip_slots = property(lambda self: list(self._slots))
    is_foldable = property(lambda self: self._foldable)
    color = property(lambda self: StemistaBridge.LIVE_PALETTE[self.color_index])

    def create_audio_clip(self, path, position):
        if self._foldable:
            raise RuntimeError("a group track holds no clips")
        self._song._making_clip(path, self.name, position)
        self._clips.append(Clip(self._main, self._song, path, start=float(position)))

    def delete_clip(self, clip):
        self._main.trace.append(("delete_clip", self.name, clip.name))
        self._clips.remove(clip)


class SongView(Lom):
    def __init__(self, main):
        Lom.__init__(self, main)
        self._selected = None

    def _select(self, track):
        self._selected = track

    selected_track = property(lambda self: self._selected, _select)


class Song(Lom):
    def __init__(self, main, tempo=120.0, playing=False, playhead=0.0, playhead_lag=True, cue_lag=True, sig=(4, 4), scale=(0, "Major", False)):
        public = dict(is_playing=playing, view=SongView(main), signature_numerator=sig[0], signature_denominator=sig[1])
        if scale is not None:  # Live 11 has no Scale Mode
            public.update(root_note=scale[0], scale_name=scale[1], scale_mode=scale[2])
        Lom.__init__(self, main, **public)
        self._tempo = tempo
        self._tracks, self._returns, self._master, self._scenes, self._cues = [], [], None, [], []
        self._position, self._moving_to = playhead, None
        self._playhead_lag, self._cue_lag = playhead_lag, cue_lag
        self._shown_cues = []  # what cue_points shows: _cues as it was when the last tick ended
        self._cues_work = True  # False: set_or_delete_cue does nothing, as if Live ignored it
        self._cue_grid = None  # beats: set_or_delete_cue snaps the locator down to this grid
        self._refused, self._ignored = set(), set()  # Clip calls that raise "refused", or change nothing
        self._auto_warp = None  # seconds -> [(beat, seconds)]: Live's tempo guess when warp goes on
        # A test's hook, called on the main thread as _on_write(kind) just before each write of kind
        # "tempo", "track" (create_audio_track), "scene" (create_scene), "clip" (create_audio_clip),
        # "delete_track" or "cue" (set_or_delete_cue). See gate and fail_at.
        self._on_write = None

    def _set_tempo(self, bpm):
        if not 20.0 <= bpm <= 999.0:
            raise ValueError("tempo {} is outside 20..999".format(bpm))
        self._written("tempo")
        self._tempo = float(bpm)

    tempo = property(lambda self: self._tempo, _set_tempo)
    tracks = property(lambda self: list(self._tracks))
    return_tracks = property(lambda self: list(self._returns))
    master_track = property(lambda self: self._master)
    scenes = property(lambda self: list(self._scenes))

    def _cue_points(self):
        return sorted(self._shown_cues if self._cue_lag else self._cues, key=lambda c: c._time)

    def _song_time(self):
        return self._position

    def _move(self, beat):
        if self._playhead_lag:
            self._moving_to = float(beat)
        else:
            self._position = float(beat)

    cue_points = property(_cue_points)
    current_song_time = property(_song_time, _move)

    def _end_tick(self):
        """The tick is over: a playhead move lands and cue_points catches up with the locators."""
        if self._moving_to is not None:
            self._position, self._moving_to = self._moving_to, None
        self._shown_cues = list(self._cues)

    def create_audio_track(self, index):
        if index != -1 and not 0 <= index < len(self._tracks):
            raise IndexError("no track index {}: -1 adds the track at the end".format(index))
        self._written("track")
        track = Track(self._main, self, "{}-Audio".format(len(self._tracks) + 1))
        track._slots = [ClipSlot(self._main, self) for _ in self._scenes]
        self._tracks.insert(len(self._tracks) if index == -1 else index, track)
        self._main.trace.append(("create_audio_track", index))

    def delete_track(self, index):
        self._written("delete_track")
        self._main.trace.append(("delete_track", self._tracks[index].name))
        del self._tracks[index]

    def create_scene(self, index):
        self._written("scene")
        at = len(self._scenes) if index == -1 else index
        self._scenes.insert(at, Scene(self._main))
        for track in self._tracks:
            track._slots.insert(at, ClipSlot(self._main, self))
        self._main.trace.append(("create_scene", index))

    def delete_scene(self, index):
        self._main.trace.append(("delete_scene", self._scenes[index].name))
        del self._scenes[index]
        for track in self._tracks:
            del track._slots[index]

    def set_or_delete_cue(self):
        at = self._position + (0.5 if self.is_playing else 0.0)
        if self._cue_grid:
            at = self._cue_grid * (at // self._cue_grid)
        self._written("cue")
        self._main.trace.append(("set_or_delete_cue", at))
        if not self._cues_work:
            return
        cue = next((c for c in self._cues if abs(c._time - at) < 1e-9), None)
        if cue is None:
            self._cues.append(CuePoint(self._main, at))
        else:
            self._cues.remove(cue)

    def stop_playing(self):
        self._main.trace.append(("stop_playing",))
        self.is_playing = False

    def _making_clip(self, path, *where):
        if not os.path.isfile(path):
            raise RuntimeError("cannot open {}".format(path))
        self._written("clip")
        self._main.trace.append(("create_audio_clip",) + where + (os.path.basename(path),))

    def _written(self, kind):
        if self._on_write is not None:
            self._on_write(kind)


class UndoSong(Song):
    """Live 12's Song, which has the undo step calls Live's own scripts use."""

    def begin_undo_step(self):
        self._main.trace.append(("begin_undo_step",))

    def end_undo_step(self):
        self._main.trace.append(("end_undo_step",))


class CInstance:
    def __init__(self, main, song):
        self.main, self.set, self.log = main, song, []

    def song(self):
        return self.set

    def log_message(self, message):
        self.log.append(message)

    def show_message(self, message):
        pass

    def schedule(self, task):
        self.main.post(task)

    def look(self, fn=None):
        """What the set holds now, read on the main thread."""
        return self.main.call(lambda: (fn or snapshot)(self.set))


def snapshot(song):
    """What a user sees of the set: each track's name, mute, color_index, Arrangement clips as
    (name, start, end) and Session clips' names, the scenes and the locators. Not the playhead."""
    return {
        "tracks": [
            (t.name, t.mute, t.color_index, [(c.name, round(c.start_time, 6), round(c.end_time, 6)) for c in t.arrangement_clips],
             [s.clip.name if s.has_clip else None for s in t.clip_slots])
            for t in song.tracks
        ],
        "scenes": [s.name for s in song.scenes],
        "cues": [(c.time, c.name) for c in song.cue_points],
    }


def names(song):
    return [t.name for t in song.tracks]


def playhead(song):
    return song.current_song_time


def undo_calls(trace):
    return [e[0] for e in trace if "undo" in e[0]]


def gate(c, kind, n):
    """Stops Live's main thread just before its n-th write of that kind from now on (Song._on_write)
    and returns (reached, go): reached is set once it stops, go lets it carry on."""
    reached, go = threading.Event(), threading.Event()
    seen = [0]

    def hook(what):
        if what == kind:
            seen[0] += 1
            if seen[0] == n:
                reached.set()
                go.wait(5)

    c.set._on_write = hook
    return reached, go


def fail_at(c, message="Live refused it", **nth):
    """Makes Live's nth[kind]-th write of each kind from now on raise message, as Live raises:
    fail_at(c, clip=2) fails the second create_audio_clip."""
    seen = {}

    def hook(what):
        seen[what] = seen.get(what, 0) + 1
        if nth.get(what) == seen[what]:
            raise RuntimeError(message)

    c.set._on_write = hook


def track(name="1-Audio", clips=(), slots=(), foldable=False):
    """A track of the set a test starts from. clips are (file, start, name); slots (scene, file, name)."""
    return {"name": name, "clips": clips, "slots": slots, "foldable": foldable}


@contextlib.contextmanager
def live(version=(12, 3, 2), tracks=(), returns=(), scenes=("", ""), cues=(), undo=True, playing=False, playhead=0.0,
         playhead_lag=True, cue_lag=True, tempo=120.0, sig=(4, 4), scale=(0, "Major", False), selected=None):
    """A running Live with that set. returns are names; selected is the index of the selected track,
    "master", "return" (the first return) or None."""
    main = MainThread()
    Live.Application.current = App(main, version)
    song = (UndoSong if undo else Song)(main, tempo=tempo, playing=playing, playhead=playhead, playhead_lag=playhead_lag,
                                        cue_lag=cue_lag, sig=sig, scale=scale)
    song._scenes = [Scene(main, name) for name in scenes]
    for spec in tracks:
        t = Track(main, song, spec["name"], spec["foldable"])
        t._slots = [ClipSlot(main, song) for _ in scenes]
        for path, start, name in spec["clips"]:
            t._clips.append(Clip(main, song, path, start=float(start), name=name))
        for scene, path, name in spec["slots"]:
            t._slots[scene]._clip = Clip(main, song, path, name=name)
        song._tracks.append(t)
    song._returns = [Track(main, song, name) for name in returns]
    song._master = Track(main, song, "Master")
    song._cues = [CuePoint(main, time, name) for time, name in cues]
    song._shown_cues = list(song._cues)
    view = object.__getattribute__(song, "view")
    if selected == "master":
        view._selected = song._master
    elif selected == "return":
        view._selected = song._returns[0]
    elif selected is not None:
        view._selected = song._tracks[selected]
    main.tick_end = song._end_tick
    c = CInstance(main, song)
    try:
        yield c
    finally:
        main.stop()
        assert not main.violations, main.violations


@contextlib.contextmanager
def bridge(c_instance, port=0):
    instance = StemistaBridge.StemistaBridge(c_instance, port=port)
    try:
        yield instance
    finally:
        instance.disconnect()


class Client:
    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.reader = self.sock.makefile("rb")

    def send(self, *requests):
        self.sock.sendall(b"".join(json.dumps(r).encode() + b"\n" for r in requests))

    def send_raw(self, data):
        self.sock.sendall(data)

    def receive(self):
        line = self.reader.readline()
        return json.loads(line) if line else None

    def ask(self, request):
        self.send(request)
        return self.receive()

    def close(self):
        self.reader.close()
        self.sock.close()


@contextlib.contextmanager
def client(port):
    c = Client(port)
    try:
        yield c
    finally:
        c.close()


def write_wav(path, beats, bpm=120.0, rate=8000):
    """A silent mono WAV that lasts `beats` at `bpm`. Returns its path."""
    return write_seconds(path, beats * 60.0 / bpm, rate)


def write_seconds(path, seconds, rate=8000):
    """A silent mono WAV of `seconds`. Returns its path."""
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack("<h", 0) * int(round(seconds * rate)))
    return path


class Folder(unittest.TestCase):
    """A test with a fresh folder for its WAVs."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name

    def wav(self, name, beats, bpm=120.0):
        return write_wav(os.path.join(self.dir, name), beats, bpm)

    def seconds(self, name, seconds):
        return write_seconds(os.path.join(self.dir, name), seconds)
