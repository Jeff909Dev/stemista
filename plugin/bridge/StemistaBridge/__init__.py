"""StemistaBridge: the Ableton Live side of Stemista (docs/design.md, "Send to Live").

stemista-engine talks to this Remote Script over TCP on 127.0.0.1:9881, one JSON object per line
each way: the "StemistaBridge protocol" section of shared/engine-api.ts. A request is {"id": <any>,
"cmd": "<name>", ...fields}. The reply echoes "id" and carries "ok"; a failure is {"id", "ok":
false, "error"}. Beats are quarter notes in song time, bar 1 at beat 0.

- hello: name, version, protocol, live (Live's version).
- live: BridgeLive: tempo, sig, playing, songTime, rootNote, scaleName, scaleMode, lastClipEnd.
- apply {plan: BridgePlan}: tracks, clips, locators, unwarped. A failed apply carries the same four
  counts beside its error: the whole tracks it made before it stopped. A track is whole or gone.

Errors: "bad request: <why>" (checked before anything is written), "unknown command", "busy" (an
apply is running), "timeout", "tempo <bpm>: <why>", "<track name>: <what went wrong>; <what became
of its track>" and Live's own messages.

Every LOM read and write runs on Live's main thread. hello and live read in one tick. apply runs
there as a job, a slice per tick, inside one undo step: Live keeps drawing and playing, and one
Cmd+Z undoes the whole send, its tempo change included.

Live loads this file as a package from <User Library>/Remote Scripts/StemistaBridge/ (install.sh).
It runs on Live's Python (3.11 in Live 12), so it uses the standard library only, and it parses as
Python 3.7.
"""
import bisect
import contextlib
import json
import math
import os
import queue
import re
import socket
import threading
import time
import traceback

import Live
from _Framework.ControlSurface import ControlSurface

NAME = "StemistaBridge"  # the protocol's name, and the folder Live loads this package from
BRIDGE_VERSION = "0.1.0"
PROTOCOL_VERSION = 1
DEFAULT_PORT = 9881
HOST = "127.0.0.1"
ACCEPT_TIMEOUT = 0.5  # how often the accept loop rechecks that the script is still running
RECV_TIMEOUT = 60.0  # same for a client that goes quiet without closing
MAIN_THREAD_TIMEOUT = 10.0  # Live runs scheduled messages every ~100 ms, slower while a set loads
MAX_LINE = 16 * 1024 * 1024  # drop a client that sends this much without a newline
TICK_SECONDS = 0.05  # LOM work a job does per main-thread tick before it hands the tick back
EPS = 1e-3  # beats: two positions closer than this are the same position
# Live may land a playhead move, and show a new locator in cue_points, only when the tick ends, so a
# locator takes several ticks. Waits longer than these and the locator counts as missing.
MOVE_TICKS = 10
CUE_TICKS = 10
NEXT_TICK = object()  # what a job step yields to hand the tick back to Live at once
MAX_BEAT = 1576800.0  # the last position Track.create_audio_clip takes
MIN_TEMPO, MAX_TEMPO = 20.0, 999.0  # Song.tempo's range
BEATS_PER_BAR = 4  # v1 is 4/4 only (docs/design.md, "Grid")
HIDDEN_MARKER = 1 / 32.0  # beats past the last warp marker where Live reports a hidden one of its own
# A clip whose warp markers put its file's first sample after clip beat 0 starts this far after
# that sample, so that Live is never asked for a start marker before its file.
FILE_START_MARGIN = 1e-6
TARGETS = ("arrangement", "session")
WARPS = ("pin", "markers")
COLOR = re.compile("#[0-9a-fA-F]{6}")

# Live's clip and track palette, by color_index: the 5 rows of 14 swatches of Live's color chooser,
# read row by row. The values are the ones Live reports as Clip.color, the keys of
# STANDARD_COLOR_PALETTE in Live 12's MIDI Remote Scripts/ableton/v3/control_surface/colors.py.
# Copied from the family's arrangement plugin (Arrange.cpp, kLivePalette), where its sends use them.
LIVE_PALETTE = (
    0xFF94A6, 0xFFA529, 0xCC9927, 0xF7F47C, 0xBFFB00, 0x1AFF2F, 0x25FFA8, 0x5CFFE8, 0x8BC5FF, 0x5480E4, 0x92A7FF, 0xD86CE4, 0xE553A0, 0xFFFFFF,
    0xFF3636, 0xF66C03, 0x99724B, 0xFFF034, 0x87FF67, 0x3DC300, 0x00BFAF, 0x19E9FF, 0x10A4EE, 0x007DC0, 0x886CE4, 0xB677C6, 0xFF39D4, 0xD0D0D0,
    0xE2675A, 0xFFA374, 0xD3AD71, 0xEDFFAE, 0xD2E498, 0xBAD074, 0x9BC48D, 0xD4FDE1, 0xCDF1F8, 0xB9C1E3, 0xCDBBE4, 0xAE98E5, 0xE5DCE1, 0xA9A9A9,
    0xC6928B, 0xB78256, 0x99836A, 0xBFBA69, 0xA6BE00, 0x7DB04D, 0x88C2BA, 0x9BB3C4, 0x85A5C2, 0x8393CC, 0xA595B5, 0xBF9FBE, 0xBC7196, 0x7B7B7B,
    0xAF3333, 0xA95131, 0x724F41, 0xDBC300, 0x85961F, 0x539F31, 0x0A9C8E, 0x236384, 0x1A2F96, 0x2F52A2, 0x624BAD, 0xA34BAD, 0xCC2E6E, 0x3C3C3C,
)


def create_instance(c_instance):
    return StemistaBridge(c_instance)


class StemistaBridge(ControlSurface):
    def __init__(self, c_instance, port=DEFAULT_PORT):
        """Live creates the surface on its main thread, for each set it loads."""
        ControlSurface.__init__(self, c_instance)
        self._commands = {"hello": self._hello, "live": self._live, "apply": self._apply}
        self._lock = threading.Lock()
        self._running = True
        self._clients = set()
        self._job = None  # the running apply, or the last one
        self._accept_thread = None
        self.listening_port = None

        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server.bind((HOST, port))
            server.listen(5)
            server.settimeout(ACCEPT_TIMEOUT)
        except OSError as e:
            server.close()
            self.log_message(NAME + ": cannot listen on {}:{}: {}".format(HOST, port, e))
            self.show_message(NAME + ": port {} is busy".format(port))
            return
        self.listening_port = server.getsockname()[1]
        self._accept_thread = threading.Thread(target=self._accept, args=(server,), name=NAME)
        self._accept_thread.daemon = True
        self._accept_thread.start()
        self.log_message(NAME + " {} listening on {}:{}".format(BRIDGE_VERSION, HOST, self.listening_port))

    def disconnect(self):
        """Live calls this when it quits, before it loads another set, or when the surface is
        deselected."""
        with self._lock:
            self._running = False
            clients = list(self._clients)
        for client in clients:
            # Wakes the client's recv at once instead of after RECV_TIMEOUT.
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        if self._accept_thread is not None:
            # The accept thread owns the listening socket and closes it on its way out, so once it
            # has joined the port is free for the next instance.
            self._accept_thread.join(2 * ACCEPT_TIMEOUT + 1.0)
        self.log_message(NAME + " stopped")
        ControlSurface.disconnect(self)

    # -- socket threads ----------------------------------------------------------------------

    def _accept(self, server):
        try:
            while self._running:
                try:
                    client, _ = server.accept()
                except socket.timeout:
                    continue
                except OSError as e:
                    self.log_message(NAME + ": accept failed: {}".format(e))
                    break
                thread = threading.Thread(target=self._serve, args=(client,), name=NAME + " client")
                thread.daemon = True
                thread.start()
        finally:
            server.close()

    def _serve(self, client):
        with self._lock:
            if not self._running:
                client.close()
                return
            self._clients.add(client)
        client.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        client.settimeout(RECV_TIMEOUT)
        pending = b""
        try:
            while self._running:
                try:
                    data = client.recv(65536)
                except socket.timeout:
                    continue
                if not data:
                    break
                pending += data
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    if line.strip():
                        client.sendall(_encode(self._reply(line)) + b"\n")
                if len(pending) > MAX_LINE:
                    self.log_message(NAME + ": request over {} bytes, closing".format(MAX_LINE))
                    break
        except OSError:
            pass  # the client went away mid-send or disconnect() shut the socket
        finally:
            with self._lock:
                self._clients.discard(client)
            client.close()

    def _reply(self, line):
        try:
            request = json.loads(line.decode("utf-8"))
        except ValueError:
            request = None
        if not isinstance(request, dict):
            return {"id": None, "ok": False, "error": "bad request"}
        response = {"id": request.get("id")}
        handler = self._commands.get(request.get("cmd"))
        if handler is None:
            response.update(ok=False, error="unknown command")
            return response
        try:
            response.update(handler(request))
        except BadRequest as e:
            response.update(ok=False, error="bad request: {}".format(e))
        except ApplyFailed as e:
            response.update(e.done, ok=False, error=e.error)
        except Refused as e:
            response.update(ok=False, error=str(e))
        except Exception as e:
            self.log_message(NAME + ": {} failed: {}".format(request.get("cmd"), traceback.format_exc()))
            response.update(ok=False, error=str(e) or type(e).__name__)
        return response

    # -- commands ----------------------------------------------------------------------------

    def _hello(self, request):
        return {"ok": True, "name": NAME, "version": BRIDGE_VERSION, "protocol": PROTOCOL_VERSION,
                "live": self._on_main_thread(_live_version)}

    def _live(self, request):
        return dict(self._on_main_thread(lambda: _live_state(self.song())), ok=True)

    def _apply(self, request):
        result = {"tracks": 0, "clips": 0, "locators": 0, "unwarped": 0}
        try:
            plan = _plan(request.get("plan"))
        except BadRequest as e:
            raise ApplyFailed("bad request: {}".format(e), result)
        try:
            self._run(self._apply_steps(plan, result))
        except Exception as e:
            if not isinstance(e, (Refused, Failed)):
                self.log_message(NAME + ": apply failed: {}".format(traceback.format_exc()))
            self.log_message(NAME + ": apply stopped after {}: {}".format(result, e))
            raise ApplyFailed(str(e) or type(e).__name__, dict(result))
        return dict(result, ok=True)

    # -- apply, on the main thread -----------------------------------------------------------

    def _apply_steps(self, plan, result):
        """The plan, in one undo step: the tempo, then each track whole (made, named, colored,
        muted, its clip made and warped) in plan order, then the locators. A track that fails
        halfway is deleted again and the apply stops there. Counts go into result as they land."""
        song = self.song()
        with _undo_step(song):
            if plan["tempo"] is not None:
                try:
                    song.tempo = plan["tempo"]
                except Exception as e:
                    raise Failed("tempo {:g}: {}".format(plan["tempo"], e))
                if abs(song.tempo - plan["tempo"]) > 1e-6:  # tempo automation, say: the clips follow Live's
                    self.log_message(NAME + ": Live kept its tempo at {} for the plan's {}".format(song.tempo, plan["tempo"]))
            index = _insert_point(song, plan["atSelected"])
            scene = None
            if plan["target"] == "session" and plan["tracks"]:
                scene = _new_scene(song, plan["sceneName"])
                yield
            try:
                for planned in plan["tracks"]:
                    track = yield from self._add_track(song, planned, index, scene, result)
                    found = _index_of(list(song.tracks), track)
                    index = len(song.tracks) if found is None else found + 1
            except BaseException:
                if scene is not None and result["clips"] == 0:
                    self._drop_scene(song, scene)
                raise
            if plan["locators"]:
                yield from self._place_locators(song, plan["locators"], result)
        self.log_message(NAME + ": apply {} to the {}: {}".format(
            ", ".join(t["name"] for t in plan["tracks"]) or "no tracks", plan["target"], result))
        return result

    def _add_track(self, song, planned, index, scene, result):
        """One audio track at index with its clip, as planned, and the track. When anything of it
        fails, or the job is cut short meanwhile, the track is deleted again and Failed says why."""
        try:
            track = _new_track(song, index)
        except Exception as e:
            raise Failed("{}: {}; no track was made".format(planned["name"], str(e) or type(e).__name__))
        try:
            track.name = planned["name"]
            try:
                track.color_index = planned["colorIndex"]
            except Exception as e:  # a color is no reason to lose the stem
                self.log_message(NAME + ": color_index {} on {} failed: {}".format(planned["colorIndex"], planned["name"], e))
            if planned["muted"]:
                track.mute = True
                if not track.mute:
                    raise RuntimeError("Live left it unmuted")
            yield
            arrangement = scene is None
            clip = _arrangement_clip(track, planned) if arrangement else _session_clip(song, track, scene, planned)
            yield
            unwarped = 0
            if planned["warp"] == "pin":
                unwarped = self._pin_tempo(clip, planned["lengthBeats"], arrangement)
                if not arrangement and not unwarped:
                    self._loop_whole_file(clip, planned["lengthBeats"])
            else:
                yield from self._warp_to_markers(clip, planned, arrangement)
        except BaseException as e:
            left = self._take_back(song, track)
            if not isinstance(e, Exception):
                raise  # the job was cut short: GeneratorExit
            why = str(e) or type(e).__name__
            raise Failed("{}: {}; {}".format(planned["name"], why, left))
        result["tracks"] += 1
        result["clips"] += 1
        result["unwarped"] += unwarped
        return track

    def _take_back(self, song, track):
        """Deletes a track that failed halfway. What happened to it, for the error."""
        index = _index_of(list(song.tracks), track)
        if index is None:
            return "its track is gone"
        try:
            song.delete_track(index)
            return "its track was taken out again"
        except Exception as e:
            self.log_message(NAME + ": deleting the half-made track {} failed: {}".format(index, e))
            return "its half-made track {} could not be taken out: {}".format(index + 1, e)

    def _drop_scene(self, song, scene):
        index = _index_of(list(song.scenes), scene)
        if index is None:
            return
        try:
            song.delete_scene(index)
        except Exception as e:
            self.log_message(NAME + ": deleting the empty scene {} failed: {}".format(index, e))

    # -- tempo lock, "pin" ---------------------------------------------------------------------

    def _pin_tempo(self, clip, beats, arrangement=True):
        """Keeps the clip warped with its file `beats` long and the clip ending there, so that it
        follows a tempo change. Live takes a short file for a loop of 1, 2, 4, 8 or 16 bars and puts
        a warp marker of its own on the file's last sample, and it loads a long file unwarped.

        Copied from the family's arrangement bridge 0.8.3, where Live 12.3.2 proved it. Warp goes
        on, then each way of pinning the file's end runs only while reading the clip back shows it
        is not yet right: moving Live's marker there, then replacing it. Returns 1 when neither made
        it right and warping is off: the clip then plays right at this tempo but no longer follows
        tempo changes. Every try that fails is logged with what Live left.

        One step is Stemista's own: a render is a whole song, which Live loads unwarped, and Live
        may warp it by its own tempo guess when Warp goes on. Markers of Live's inside the file
        would bend a render that is already at the tempo, so they are taken out first (_bent), and
        a clip only counts as pinned when every marker lies on the straight line from (0, 0) to
        the file's end (_pinned)."""
        seconds = clip.sample_length / float(clip.sample_rate)
        try:
            if not clip.warping:
                clip.warping = True
        except Exception as e:
            self.log_message(NAME + ": warping on {} failed: {}".format(clip.name, e))
        try:
            if clip.warping and _bent(clip, seconds):
                _drain(self._markers_steps(clip, [(0.0, 0.0), (float(beats), seconds)]))
        except Exception as e:
            self.log_message(NAME + ": straightening {} failed: {}".format(clip.name, e))
        for how, pin in (("move_warp_marker", _move_end), ("remove_warp_marker and add_warp_marker", _replace_end)):
            try:
                if _pinned(clip, beats, seconds, arrangement):
                    return 0
                pin(clip, beats, seconds, arrangement)
                if not _pinned(clip, beats, seconds, arrangement):
                    self.log_message(NAME + ": {} left {}: {}".format(how, clip.name, _pin_state(clip, beats, seconds, arrangement)))
            except Exception as e:
                self.log_message(NAME + ": {} on {} failed: {}".format(how, clip.name, e))
        try:
            if _pinned(clip, beats, seconds, arrangement):
                return 0
        except Exception as e:
            self.log_message(NAME + ": reading the warp of {} failed: {}".format(clip.name, e))
        clip.warping = False
        return 1

    def _loop_whole_file(self, clip, beats):
        """A pinned Session clip loops over its whole file. What Live refuses is logged and never
        fails the track: the clip still plays the file once, on the grid."""
        try:
            _set_region(clip, 0.0, float(beats), arrangement=False)
            if not clip.looping or abs(clip.loop_start) > EPS or abs(clip.loop_end - beats) > EPS:
                self.log_message(NAME + ": {} loops {} from {} to {}, not 0 to {}".format(
                    clip.name, clip.looping, clip.loop_start, clip.loop_end, beats))
        except Exception as e:
            self.log_message(NAME + ": looping {} failed: {}".format(clip.name, e))

    # -- tempo lock, "markers" ------------------------------------------------------------------

    def _warp_to_markers(self, clip, planned, arrangement):
        """Warps the clip by the plan's [beat, seconds] markers in place of Live's own, then makes
        it play clip beats planned["first"] to lengthBeats. Raises with what Live left when reading
        the clip back shows it is not so: a stem off the grid is worse than no stem."""
        markers = planned["markers"]
        seconds = clip.sample_length / float(clip.sample_rate)
        if markers[-1][1] > seconds + 1.0 / clip.sample_rate:
            raise RuntimeError("its last warp marker is at {:g} s, past the file's end at {:g} s".format(markers[-1][1], seconds))
        if not clip.warping:
            clip.warping = True
        if not clip.warping:
            raise RuntimeError("Live left warping off")
        yield from self._markers_steps(clip, markers)
        _set_region(clip, planned["first"], planned["lengthBeats"], arrangement)
        problem = _region_problem(clip, planned, arrangement)
        if problem:
            raise RuntimeError(problem)

    def _markers_steps(self, clip, markers):
        """Steps that leave the warped clip with these [beat, seconds] markers, which rise in both,
        and none of Live's that bends them. Raises with what is wrong when reading it back shows so.

        Live keeps at least one marker and takes a new one only strictly between its neighbours,
        in beats and in seconds. So Live's markers go first, all but one; then each of the plan's
        that Live takes beside that one; then that one, unless it lies on the plan's tempo map
        (or Live will not let it go: then it is moved onto the map); then the plan's markers it was
        in the way of. A marker Live reports past the last one, its hidden one, is left alone."""
        tempo_map = _TempoMap(markers)
        tol = 1.0 / clip.sample_rate
        refused = []
        for beat, at in reversed(_visible(clip)[1:]):
            if not tempo_map.holds(beat, at, tol):
                try:
                    clip.remove_warp_marker(beat)
                except Exception as e:
                    refused.append(e)
                yield
        if refused:
            self.log_message(NAME + ": {} of Live's warp markers on {} stayed: {}".format(len(refused), clip.name, refused[0]))
        there = _Points(_visible(clip))
        waiting = []
        for beat, at in markers:
            if not there.holds(beat, at, tol):
                try:
                    clip.add_warp_marker(_warp_marker(beat, at))
                except Exception:
                    waiting.append((beat, at))
                yield
        for beat, at in _visible(clip):
            if abs(tempo_map.beat_at(at) - beat) > EPS:
                try:
                    clip.remove_warp_marker(beat)
                except Exception as e:
                    self.log_message(NAME + ": Live kept its warp marker at beat {} on {} ({}): moving it onto the map".format(beat, clip.name, e))
                    try:
                        clip.move_warp_marker(beat, tempo_map.beat_at(at) - beat)
                    except Exception as e:
                        self.log_message(NAME + ": moving it failed: {}".format(e))
                yield
        failed = []
        for beat, at in waiting:
            try:
                clip.add_warp_marker(_warp_marker(beat, at))
            except Exception as e:
                failed.append("beat {:g}: {}".format(beat, e))
            yield
        if failed:
            self.log_message(NAME + ": {} warp markers on {} failed, the first at {}".format(len(failed), clip.name, failed[0]))
        problem = _markers_problem(clip, markers, tempo_map, tol)
        if problem:
            raise RuntimeError("warp markers: " + problem)

    # -- locators ------------------------------------------------------------------------------

    def _place_locators(self, song, locators, result):
        """Each planned locator that is on its beat with its name in the end counts in
        result["locators"]: put there now, or already there. A locator of someone else's on that
        beat stays as it is, logged."""
        pending = []
        for locator in locators:
            cue = _cue_at(song, locator["beat"])
            if cue is None:
                pending.append(locator)
            elif cue.name == locator["name"]:
                result["locators"] += 1
            else:
                self._log_held(cue, locator)

        def place(locator):
            try:
                placed = yield from self._place_locator(song, locator)
            except Exception as e:
                self.log_message(NAME + ": locator {!r} at beat {} failed: {}".format(locator["name"], locator["beat"], e))
                placed = False
            if placed:
                result["locators"] += 1

        if pending:
            yield from _at_playhead(song, pending, place)

    def _place_locator(self, song, locator):
        """Puts a locator named locator["name"] at locator["beat"], over as many ticks as Live takes.
        True once it is there, False (logged) when it never appeared or when a locator turned up on
        that beat meanwhile: the toggle would delete that one, so it is left as it is. Copied from
        the family's arrangement bridge 0.8.3, where Live 12.3.2 proved it."""
        beat = float(locator["beat"])
        if not (yield from _move_playhead(song, beat)):
            self.log_message(NAME + ": the playhead never reached beat {}: no locator {!r}".format(beat, locator["name"]))
            return False
        held = _cue_at(song, beat)
        if held is not None:
            self._log_held(held, locator)
            return False
        before = _cue_times(song)
        appeared = yield from _toggle_cue(song, beat, True)
        after = _cue_times(song)
        for gone in _missing_from(before, after):
            self.log_message(NAME + ": set_or_delete_cue for beat {} deleted the locator at beat {}".format(beat, gone))
        for stray in _missing_from(after, before):
            if abs(stray - beat) >= EPS:
                deleted = yield from self._delete_cue(song, stray)
                self.log_message(NAME + ": the locator for {!r} landed at beat {}, not {}: {}".format(
                    locator["name"], stray, beat, "deleted" if deleted else "could not delete it"))
        cue = _cue_at(song, beat)
        if not appeared or cue is None:
            self.log_message(NAME + ": no locator appeared at beat {} for {!r}".format(beat, locator["name"]))
            return False
        cue.name = locator["name"]
        return True

    def _log_held(self, cue, locator):
        self.log_message(NAME + ": beat {} has the locator {!r}, so no locator {!r}".format(cue.time, cue.name, locator["name"]))

    def _delete_cue(self, song, beat):
        """Deletes the locator at beat while it is still there. True once cue_points no longer
        shows it."""
        if _cue_at(song, beat) is None:
            return False
        if not (yield from _move_playhead(song, beat)) or _cue_at(song, beat) is None:
            self.log_message(NAME + ": could not delete the locator at beat {}".format(beat))
            return False
        if not (yield from _toggle_cue(song, beat, False)):
            self.log_message(NAME + ": the locator at beat {} is still there".format(beat))
            return False
        return True

    # -- jobs --------------------------------------------------------------------------------

    def _run(self, steps):
        """Runs the generator `steps` on Live's main thread and returns what it returns.

        Each tick runs steps for up to TICK_SECONDS, then hands the tick back to Live. Each step
        yields None, or NEXT_TICK to hand the tick back at once, so that what it wrote lands before
        the next step reads the set. One job at a time: another is refused as "busy".
        Gives up when no step has run for MAIN_THREAD_TIMEOUT; the next tick then closes `steps`,
        which takes a half-made track back, ends the undo step and puts the playhead back.
        """
        with self._lock:
            if self._job is not None and not self._job.finished:
                steps.close()
                raise Refused("busy")
            job = self._job = _Job()
        box = queue.Queue(maxsize=1)

        def finish(ok, value):
            with self._lock:
                job.finished = True
            box.put((ok, value))

        def tick():
            if job.cancelled:
                try:
                    steps.close()
                finally:
                    finish(False, Refused("cancelled"))
                return
            deadline = time.monotonic() + TICK_SECONDS
            try:
                while True:
                    step = next(steps)
                    with self._lock:
                        job.steps += 1
                    if step is NEXT_TICK or time.monotonic() >= deadline:
                        break
            except StopIteration as stop:
                finish(True, stop.value)
                return
            except Exception as e:
                finish(False, e)
                return
            # Not 0: from inside a scheduled message, Live's TaskGroup runs a delay-0 message in
            # the same tick, as it walks the very list that schedule_message appends to.
            self.schedule_message(1, tick)

        self.schedule_message(0, tick)
        seen = 0
        while True:
            try:
                ok, value = box.get(timeout=MAIN_THREAD_TIMEOUT)
                break
            except queue.Empty:
                with self._lock:
                    stalled = job.steps == seen or not self._running
                    seen = job.steps
                    job.cancelled = stalled
                if stalled:
                    raise Refused("timeout")
        if not ok:
            raise value
        return value

    def _on_main_thread(self, read):
        """Runs `read` on Live's main thread and returns its result: the LOM is not thread-safe.

        Live 12's _Framework compiles its asserts out, so schedule_message(0, ...) from this thread
        queues the task for the next tick instead of raising, and the task never runs here.
        """
        box = queue.Queue(maxsize=1)

        def task():
            try:
                box.put((True, read()))
            except Exception as e:
                box.put((False, e))

        self.schedule_message(0, task)
        try:
            ok, value = box.get(timeout=MAIN_THREAD_TIMEOUT)
        except queue.Empty:
            raise Refused("timeout")
        if not ok:
            raise value
        return value


class _Job:
    """One apply: how many steps it ran and whether it ended, under the bridge's lock."""

    def __init__(self):
        self.steps = 0
        self.cancelled = False
        self.finished = False


class BadRequest(ValueError):
    """The request breaks the protocol: refused before anything touches the set."""


class Refused(Exception):
    """The bridge refuses or gives up: the error is this message, with no traceback logged."""


class Failed(Exception):
    """A step of an apply failed for a reason the message says."""


class ApplyFailed(Exception):
    """An apply that stopped: the error, and the counts of what it did before."""

    def __init__(self, error, done):
        Exception.__init__(self, error)
        self.error, self.done = error, done


# -- the set, read and written on the main thread ---------------------------------------------


def _live_version():
    app = Live.Application.get_application()
    return "{}.{}.{}".format(app.get_major_version(), app.get_minor_version(), app.get_bugfix_version())


def _live_state(song):
    """BridgeLive. Live 11 has no Scale Mode, so scaleMode is false there."""
    return {
        "tempo": float(song.tempo),
        "sig": [int(song.signature_numerator), int(song.signature_denominator)],
        "playing": bool(song.is_playing),
        "songTime": float(song.current_song_time),
        "rootNote": int(getattr(song, "root_note", 0)),
        "scaleName": str(getattr(song, "scale_name", "")),
        "scaleMode": bool(getattr(song, "scale_mode", False)),
        "lastClipEnd": _last_clip_end(song),
    }


def _last_clip_end(song):
    """Where the set's last Arrangement clip ends, in beats; 0 for none. A group track has none."""
    end = 0.0
    for track in song.tracks:
        if track.is_foldable:
            continue
        for clip in track.arrangement_clips:
            end = max(end, float(clip.end_time))
    return end


@contextlib.contextmanager
def _undo_step(song):
    """One Cmd+Z undoes the whole job, across all its ticks, when Live has begin_undo_step."""
    undoable = hasattr(song, "begin_undo_step")
    if undoable:
        song.begin_undo_step()
    try:
        yield
    finally:
        if undoable:
            song.end_undo_step()


def _index_of(items, item):
    """The index of item in items by Live's equality, None when it is not there."""
    for i, candidate in enumerate(items):
        if item is not None and candidate == item:
            return i
    return None


def _insert_point(song, at_selected):
    """Where the first new track goes: right after the selected track when at_selected and it is
    one of song.tracks (not a return or the master), else after the last track."""
    tracks = list(song.tracks)
    if at_selected:
        index = _index_of(tracks, song.view.selected_track)
        if index is not None:
            return index + 1
    return len(tracks)


def _new_track(song, index):
    """A new audio track at index. At the end of the set it passes -1, the index Live documents
    for the end, not the index past the last track. create_audio_track returns nothing to rely
    on, so the track is read back."""
    if not 0 <= index < len(song.tracks):
        index = -1
    song.create_audio_track(index)
    return list(song.tracks)[index]


def _new_scene(song, name):
    """A new scene at the end of the set, so no clip lands in a scene the user had."""
    song.create_scene(-1)
    scene = list(song.scenes)[-1]
    scene.name = name
    return scene


def _arrangement_clip(track, planned):
    """The planned file as a clip at its position. start_time is read-only, so the clip is born
    there and found there."""
    position = planned["position"]
    track.create_audio_clip(planned["file"], position)
    for clip in track.arrangement_clips:
        if abs(clip.start_time - position) < EPS:
            return clip
    raise RuntimeError("Live made no clip at beat {:g}".format(position))


def _session_clip(song, track, scene, planned):
    index = _index_of(list(song.scenes), scene)
    if index is None:
        raise RuntimeError("its scene is gone")
    slot = list(track.clip_slots)[index]
    slot.create_audio_clip(planned["file"])
    if not slot.has_clip:
        raise RuntimeError("Live made no clip in scene {}".format(index + 1))
    return slot.clip


def _at_playhead(song, items, visit):
    """Runs the steps of visit(item) for each item and puts the playhead back at the end.

    Live sets and deletes a locator only under the playhead, so visit moves it. A running transport
    would carry it on before the cue lands, so it stops first and stays stopped.
    """
    if song.is_playing:
        song.stop_playing()
        yield NEXT_TICK
    playhead = song.current_song_time
    try:
        for item in items:
            yield from visit(item)
            yield
    finally:
        song.current_song_time = playhead


def _move_playhead(song, beat):
    """Moves the playhead to beat and waits at least one tick for the move to land. True once
    current_song_time reads beat."""
    song.current_song_time = beat
    for _ in range(MOVE_TICKS):
        yield NEXT_TICK
        if abs(song.current_song_time - beat) < EPS:
            return True
    return False


def _toggle_cue(song, beat, appears):
    """set_or_delete_cue with the playhead on beat, then waits for cue_points to show a locator at
    beat (appears) or none there (not appears). True once it does."""
    song.set_or_delete_cue()
    for _ in range(CUE_TICKS):
        yield NEXT_TICK
        if (_cue_at(song, beat) is not None) == appears:
            return True
    return False


def _cue_times(song):
    return [cue.time for cue in song.cue_points]


def _missing_from(have, others):
    """The times in have that others lacks, counted with repeats."""
    left = list(others)
    out = []
    for t in have:
        match = next((i for i, o in enumerate(left) if abs(o - t) < EPS), None)
        if match is None:
            out.append(t)
        else:
            del left[match]
    return out


def _cue_at(song, beat):
    for cue in song.cue_points:
        if abs(cue.time - beat) < EPS:
            return cue
    return None


# -- warp, read and written on the main thread --------------------------------------------------


def _drain(steps):
    """Runs a generator of steps to its end in this tick."""
    for _ in steps:
        pass


def _visible(clip):
    """The clip's warp markers as (beat, seconds), without the hidden one Live reports
    HIDDEN_MARKER beats past the last, at the last segment's tempo: [[0, 0], [8, 2], [8.03125,
    2.0078125]] for a clip of 8 beats in a set Live 12.3.2 saved."""
    found = [(float(m.beat_time), float(m.sample_time)) for m in clip.warp_markers]
    if len(found) >= 2 and abs(found[-1][0] - found[-2][0] - HIDDEN_MARKER) < 1e-6:
        found.pop()
    return found


def _bent(clip, seconds):
    """True when the clip has a warp marker that is neither at beat 0 on the file's first sample
    nor on its last sample: Live's own tempo guess, inside a file that needs none."""
    near = 0.5 / clip.sample_rate
    for beat, at in _visible(clip):
        if (abs(beat) > EPS or abs(at) >= near) and abs(at - seconds) >= near:
            return True
    return False


def _straight(clip, beats, seconds):
    """True when every warp marker plays its sample where a file of `seconds` that lasts `beats`
    at one tempo plays it."""
    return all(abs(beat - at * beats / seconds) <= EPS for beat, at in _visible(clip))


def _file_end_beat(clip, seconds):
    """The beat where the clip plays the sample `seconds` into its file, by its warp markers, None
    when they cannot say. Past the last marker it keeps the last segment's tempo: Live's own last
    marker is hidden, past the end, to give that tempo."""
    markers = sorted((m.sample_time, m.beat_time) for m in clip.warp_markers)
    segments = list(zip(markers, markers[1:]))
    if not segments:
        return None
    (s0, b0), (s1, b1) = next((pair for pair in segments if seconds <= pair[1][0]), segments[-1])
    if s1 <= s0:
        return None
    return b0 + (seconds - s0) * (b1 - b0) / (s1 - s0)


def _length_of(clip, arrangement):
    """How long the clip plays: in the Arrangement from its start to its end, in a slot its loop."""
    return clip.end_time - clip.start_time if arrangement else clip.length


def _file_ends_at(clip, beats, seconds):
    end = _file_end_beat(clip, seconds)
    return end is not None and abs(end - beats) <= EPS


def _pinned(clip, beats, seconds, arrangement):
    """True when the clip is warped at one tempo, its file of `seconds` ends at `beats` and so does
    the clip."""
    return (clip.warping and _file_ends_at(clip, beats, seconds) and abs(_length_of(clip, arrangement) - beats) <= EPS
            and _straight(clip, beats, seconds))


def _pin_state(clip, beats, seconds, arrangement):
    """What the log says of a clip _pinned refuses."""
    return "warping {}, its file ends at beat {} and it plays {} beats, not {}; warp markers {}".format(
        clip.warping, _file_end_beat(clip, seconds), _length_of(clip, arrangement), beats,
        ", ".join("{}@{}s".format(m.beat_time, m.sample_time) for m in clip.warp_markers))


def _end_marker(clip, seconds):
    """The warp marker on the file's last sample, None when it has none: Live puts one there when
    it reads the file as a loop."""
    near = 0.5 / clip.sample_rate
    return next((m for m in clip.warp_markers if abs(m.sample_time - seconds) < near), None)


def _warp_marker(beats, seconds):
    # A WarpMarker, not a dict, and sample_time in seconds: Live's own MxDCore builds the marker as
    # Live.Clip.WarpMarker(beat_time=..., sample_time=samples / sample_rate).
    return Live.Clip.WarpMarker(beat_time=float(beats), sample_time=float(seconds))


def _move_end(clip, beats, seconds, arrangement):
    """Moves Live's marker on the file's last sample to `beats`, or adds one there when Live put
    none: a marker added on another's sample time is refused. Then ends the clip there."""
    if not _file_ends_at(clip, beats, seconds):
        end = _end_marker(clip, seconds)
        if end is None:
            clip.add_warp_marker(_warp_marker(beats, seconds))
        else:
            clip.move_warp_marker(end.beat_time, float(beats) - end.beat_time)
    _end_clip(clip, beats, arrangement)


def _replace_end(clip, beats, seconds, arrangement):
    """Takes out Live's marker on the file's last sample and adds one at `beats` in its place, then
    ends the clip there."""
    if not _file_ends_at(clip, beats, seconds):
        end = _end_marker(clip, seconds)
        if end is not None:
            clip.remove_warp_marker(end.beat_time)
        clip.add_warp_marker(_warp_marker(beats, seconds))
    _end_clip(clip, beats, arrangement)


def _end_clip(clip, beats, arrangement):
    """Ends the clip at `beats`, where its file now ends. A warp marker moves the file under the
    clip, not the clip's end. An Arrangement clip that loops keeps its length whatever its loop, so
    it stops looping and ends at its end marker; a slot's clip loops over the whole file."""
    if abs(_length_of(clip, arrangement) - beats) <= EPS:
        return
    if arrangement:
        clip.looping = False
        clip.end_marker = float(beats)
    else:
        clip.loop_end = float(beats)


def _set_region(clip, first, end, arrangement):
    """Makes the clip play clip beats first to end: in the Arrangement once, unlooped, from its
    start marker to its end marker; in a slot looping over them, from its start marker. Each pair
    is written in the order that keeps its start before its end, and only what differs."""
    if arrangement:
        if clip.looping:
            clip.looping = False
        _set_pair(clip, "start_marker", "end_marker", first, end)
    else:
        if not clip.looping:
            clip.looping = True
        _set_pair(clip, "loop_start", "loop_end", first, end)
        if abs(clip.start_marker - first) > EPS:
            clip.start_marker = first


def _set_pair(clip, low, high, start, end):
    if start >= getattr(clip, high):
        setattr(clip, high, end)
    if abs(getattr(clip, low) - start) > EPS:
        setattr(clip, low, start)
    if abs(getattr(clip, high) - end) > EPS:
        setattr(clip, high, end)


def _region_problem(clip, planned, arrangement):
    """What is wrong with the clip's place and length once its markers are in, None when nothing.
    In the Arrangement song beat start_time plays clip beat start_marker, so planned["position"]
    plays clip beat planned["first"]: clip beat 0 is on the planned start."""
    first, end = planned["first"], planned["lengthBeats"]
    if arrangement:
        if abs(clip.start_time - planned["position"]) > EPS or abs(clip.start_marker - first) > EPS:
            return "the clip starts at beat {:g} on clip beat {:g}, not at beat {:g} on clip beat {:g}".format(
                clip.start_time, clip.start_marker, planned["position"], first)
        if clip.looping or abs(clip.end_time - clip.start_time - (end - first)) > EPS:
            return "the clip plays {:g} beats{}, not {:g}".format(
                clip.end_time - clip.start_time, " looping" if clip.looping else "", end - first)
        return None
    if not clip.looping or abs(clip.loop_start - first) > EPS or abs(clip.loop_end - end) > EPS:
        return "the clip loops {} from beat {:g} to {:g}, not from {:g} to {:g}".format(
            "on" if clip.looping else "off", clip.loop_start, clip.loop_end, first, end)
    return None


def _markers_problem(clip, markers, tempo_map, tol):
    """What reading the warp markers back shows is wrong, None when nothing: a planned marker
    Live lacks, or one of Live's off the planned tempo map (its hidden one lies on it)."""
    have = [(float(m.beat_time), float(m.sample_time)) for m in clip.warp_markers]
    there = _Points(have)
    missing = [beat for beat, at in markers if not there.holds(beat, at, tol)]
    stray = [beat for beat, at in have if abs(tempo_map.beat_at(at) - beat) > EPS]
    if not missing and not stray:
        return None
    parts = []
    if missing:
        parts.append("{} of the {} planned are missing, the first at beat {:g}".format(len(missing), len(markers), missing[0]))
    if stray:
        parts.append("{} of Live's bend them, the first at beat {:g}".format(len(stray), stray[0]))
    return "; ".join(parts)


class _Points:
    """(beat, seconds) points, found by their seconds."""

    def __init__(self, points):
        self.points = sorted(points, key=lambda p: p[1])
        self.seconds = [p[1] for p in self.points]

    def holds(self, beat, seconds, tol):
        """True when a point is within EPS beats and tol seconds of (beat, seconds)."""
        i = bisect.bisect_left(self.seconds, seconds - tol)
        while i < len(self.points) and self.seconds[i] <= seconds + tol:
            if abs(self.points[i][0] - beat) <= EPS:
                return True
            i += 1
        return False


class _TempoMap(_Points):
    """The clip beat each second of a file plays at, by warp markers [beat, seconds] that rise in
    both: on the line through the two markers around it, and before the first and after the last
    at the tempo of the segment next to it, as Live plays a clip."""

    def beat_at(self, seconds):
        i = min(max(bisect.bisect_right(self.seconds, seconds) - 1, 0), len(self.points) - 2)
        (b0, s0), (b1, s1) = self.points[i], self.points[i + 1]
        return b0 + (seconds - s0) * (b1 - b0) / (s1 - s0)


# -- colors ------------------------------------------------------------------------------------


def _oklab(rgb):
    """sRGB to OKLab (Bjorn Ottosson, 2020)."""
    def linear(c):
        v = c / 255.0
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    r, g, b = linear((rgb >> 16) & 0xFF), linear((rgb >> 8) & 0xFF), linear(rgb & 0xFF)
    l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) ** (1 / 3.0)
    m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) ** (1 / 3.0)
    s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) ** (1 / 3.0)
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


_PALETTE_LAB = [_oklab(rgb) for rgb in LIVE_PALETTE]


def nearest_color_index(rgb):
    """The color_index of Live's palette color nearest rgb in OKLab, the lower index on a tie."""
    target = _oklab(rgb)
    return min(range(len(_PALETTE_LAB)), key=lambda i: (sum((a - b) ** 2 for a, b in zip(_PALETTE_LAB[i], target)), i))


# -- plans, checked on the socket thread before anything touches the set ----------------------


def _plan(plan):
    """The BridgePlan of shared/engine-api.ts, checked, with what the main thread needs worked
    out: each track's colorIndex, and where its clip goes (_track)."""
    if not isinstance(plan, dict):
        raise BadRequest("plan is missing or not an object")
    target = plan.get("target")
    if target not in TARGETS:
        raise BadRequest("plan.target {!r} is not one of {}".format(target, ", ".join(TARGETS)))
    tempo = plan.get("tempo")
    if tempo is not None:
        tempo = _number(plan, "tempo", "plan")
        if not MIN_TEMPO <= tempo <= MAX_TEMPO:
            raise BadRequest("plan.tempo {:g} is outside {:g}..{:g}".format(tempo, MIN_TEMPO, MAX_TEMPO))
    tracks = _list(plan, "tracks", "plan")
    locators = _list(plan, "locators", "plan")
    return {
        "target": target,
        "tempo": tempo,
        "atSelected": _boolean(plan, "atSelected", "plan"),
        "sceneName": _text(plan, "sceneName", "plan") if target == "session" else None,
        "tracks": [_track(track, "plan.tracks[{}]".format(i), target) for i, track in enumerate(tracks)],
        "locators": [_locator(locator, "plan.locators[{}]".format(i)) for i, locator in enumerate(locators)],
    }


def _track(item, where, target):
    """A BridgeTrack, and where its clip goes. "first" is the clip beat its clip plays from: 0, or
    for "markers" whose beat 0 falls before the file's first sample, that sample's beat (rounded
    up to a bar in a slot, which starts playing on a bar line). In the Arrangement the clip is
    made at "position", startBeat + first, so that clip beat 0 lands on startBeat."""
    if not isinstance(item, dict):
        raise BadRequest("{} is not an object".format(where))
    name = _text(item, "name", where)
    color = item.get("color")
    if not isinstance(color, str) or COLOR.fullmatch(color) is None:
        raise BadRequest("{}.color {!r} is not #rrggbb".format(where, color))
    path = _text(item, "file", where)
    if not os.path.isabs(path) or not os.path.isfile(path):
        raise BadRequest("{}.file is not a file: {}".format(where, path))
    muted = _boolean(item, "muted", where)
    start = _number(item, "startBeat", where)
    length = _number(item, "lengthBeats", where)
    if length <= 0:
        raise BadRequest("{}.lengthBeats {:g} is not positive".format(where, length))
    warp = item.get("warp")
    if warp not in WARPS:
        raise BadRequest("{}.warp {!r} is not one of {}".format(where, warp, ", ".join(WARPS)))
    markers, first = None, 0.0
    if warp == "markers":
        markers = _markers(item.get("markers"), where + ".markers")
        first = _file_start_beat(markers)
        if target == "session":
            first = float(BEATS_PER_BAR * math.ceil(first / BEATS_PER_BAR))
        if length <= first + EPS:
            raise BadRequest("{}.lengthBeats {:g} ends before the clip can start, at clip beat {:g}".format(where, length, first))
    position = start + first
    if target == "arrangement" and not (0 <= start and position <= MAX_BEAT):
        raise BadRequest("{}.startBeat {:g} is outside 0..{:g}".format(where, start, MAX_BEAT))
    return {"name": name, "colorIndex": nearest_color_index(int(color[1:], 16)), "file": path, "muted": muted,
            "startBeat": start, "lengthBeats": length, "warp": warp, "markers": markers, "first": first, "position": position}


def _markers(value, where):
    """At least two [beat, seconds] that rise in both, seconds from the file's start."""
    if not isinstance(value, list) or len(value) < 2:
        raise BadRequest("{} is not a list of two or more [beat, seconds]".format(where))
    out = []
    for i, pair in enumerate(value):
        if not isinstance(pair, list) or len(pair) != 2 or not all(_is_number(x) for x in pair):
            raise BadRequest("{}[{}] is not [beat, seconds]".format(where, i))
        beat, seconds = float(pair[0]), float(pair[1])
        if seconds < 0:
            raise BadRequest("{}[{}] is at {:g} s, before the file's start".format(where, i, seconds))
        if out and (beat <= out[-1][0] or seconds <= out[-1][1]):
            raise BadRequest("{}[{}] does not come after {}[{}] in beats and in seconds".format(where, i, where, i - 1))
        out.append((beat, seconds))
    return out


def _file_start_beat(markers):
    """The clip beat where the file's first sample plays by these markers, at the first segment's
    tempo before the first marker, plus FILE_START_MARGIN; 0 when that is at or before beat 0."""
    (b0, s0), (b1, s1) = markers[0], markers[1]
    beat = b0 - s0 * (b1 - b0) / (s1 - s0)
    return beat + FILE_START_MARGIN if beat > 0 else 0.0


def _locator(item, where):
    if not isinstance(item, dict):
        raise BadRequest("{} is not an object".format(where))
    beat = _number(item, "beat", where)
    if not 0 <= beat <= MAX_BEAT:
        raise BadRequest("{}.beat {:g} is outside 0..{:g}".format(where, beat, MAX_BEAT))
    name = item.get("name")
    if not isinstance(name, str):
        raise BadRequest("{}.name is missing or not a string".format(where))
    return {"beat": beat, "name": name}


def _is_number(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def _number(item, key, where):
    value = item.get(key)
    if not _is_number(value):
        raise BadRequest("{}.{} is missing or not a number".format(where, key))
    return float(value)


def _boolean(item, key, where):
    value = item.get(key)
    if not isinstance(value, bool):
        raise BadRequest("{}.{} is missing or not a boolean".format(where, key))
    return value


def _text(item, key, where):
    value = item.get(key)
    if not isinstance(value, str) or not value:
        raise BadRequest("{}.{} is missing or not a string".format(where, key))
    return value


def _list(item, key, where):
    value = item.get(key)
    if not isinstance(value, list):
        raise BadRequest("{}.{} is missing or not a list".format(where, key))
    return value


def _encode(response):
    return json.dumps(response, ensure_ascii=False).encode("utf-8")
