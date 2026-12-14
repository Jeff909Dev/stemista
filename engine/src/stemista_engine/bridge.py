"""Client for StemistaBridge, the Remote Script inside Live: one JSON object per line on 127.0.0.1:9881
(shared/engine-api.ts, bottom). Each request opens its own connection, writes one line and reads the reply line
with the same id. Tests point it at a fake bridge on an ephemeral port; nothing here ever picks 9881 by itself
except the default the server passes in.
"""
from __future__ import annotations

import itertools
import json
import re
import socket
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable

from .errors import EngineError
from .models import BridgeHealth, BridgeLive, BridgePlan, Key, LiveState

PORT = 9881
PROTOCOL = 1
BRIDGE_VERSION = (0, 1, 0)  # the oldest bridge the engine works with (shared/contract.ts)
SCRIPT = "StemistaBridge"

FIX = {
    "notInstalled": "Install Stemista again: its installer puts StemistaBridge in Live's User Library. Then restart Live.",
    "missing": "Open Live's Settings > Link, Tempo & MIDI and pick StemistaBridge as a Control Surface.",
    "incompatible": "Install the latest Stemista, then restart Live so it loads the new StemistaBridge.",
}
REASON = {
    "notInstalled": "StemistaBridge is not installed in Live",
    "missing": "Live is closed, or StemistaBridge is not chosen as a Control Surface",
    "incompatible": "Something other than a compatible StemistaBridge answers on the bridge port",
}

# Live 12's scale names (Song.scale_name) that name a key the shift rule knows; any other gives no key.
MAJOR_SCALES = {"major", "lydian", "mixolydian"}
MINOR_SCALES = {"minor", "aeolian", "dorian", "phrygian", "locrian", "harmonic minor", "melodic minor"}


class BridgeRefused(EngineError):
    """The bridge answered ok: false; `reply` holds what it sent (a failed apply carries its counts)."""

    def __init__(self, cmd: str, error: str, reply: dict):
        super().__init__(f"Live refused {cmd}: {error}", _fix_for(error), 409)
        self.error = error
        self.reply = reply


def _fix_for(error: str) -> str | None:
    if error == "busy":
        return "Live is still applying another send; try again in a moment."
    if error == "timeout":
        return "Live took too long; try again, or send fewer stems."
    if error.startswith("bad request"):
        return "Update Stemista: the engine and StemistaBridge disagree on the plan."
    return None


class BridgeDown(Exception):
    def __init__(self, status: str, detail: str = ""):
        super().__init__(detail or REASON[status])
        self.status = status

    def engine_error(self) -> EngineError:
        return EngineError(REASON[self.status], FIX[self.status], 503)


def windows_documents() -> Path | None:
    """Windows' Documents folder as the shell knows it (CSIDL_PERSONAL), which OneDrive may have moved to
    ~/OneDrive/Documents; None elsewhere or when the shell does not say."""
    if sys.platform != "win32":
        return None
    import ctypes
    buffer = ctypes.create_unicode_buffer(32768)
    if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buffer) != 0 or not buffer.value:
        return None
    return Path(buffer.value)


def user_libraries(home: Path | None = None, platform: str = sys.platform) -> list[Path]:
    """Every User Library a Live version's Library.cfg names, then the default one.

        Mac      ~/Library/Preferences/Ableton/Live */Library.cfg               ~/Music/Ableton/User Library
        Windows  ~/AppData/Roaming/Ableton/Live */Preferences/Library.cfg   <Documents>/Ableton/User Library

    On Windows <Documents> is the shell's Documents folder (where Live and the installer put the default library,
    under OneDrive when it moved Documents there), then ~/Documents when that differs. `home` (tests) stands in
    for the user's home and skips the shell."""
    shell = windows_documents() if platform == "win32" and home is None else None
    home = Path.home() if home is None else home
    if platform == "win32":
        configs = (home / "AppData" / "Roaming" / "Ableton").glob("Live */Preferences/Library.cfg")
        documents = list(dict.fromkeys([d for d in (shell, home / "Documents") if d is not None]))
        defaults = [d / "Ableton" / "User Library" for d in documents]
    else:
        configs = (home / "Library" / "Preferences" / "Ableton").glob("Live */Library.cfg")
        defaults = [home / "Music" / "Ableton" / "User Library"]
    found: list[Path] = []
    for cfg in sorted(configs):
        try:
            project = ET.parse(cfg).getroot().find(".//UserLibrary/LibraryProject")
            found.append(Path(project.find("ProjectPath").get("Value")) / project.find("ProjectName").get("Value"))
        except (ET.ParseError, AttributeError, TypeError, OSError):
            continue
    return found + defaults


def version(text: str) -> tuple[int, ...]:
    return tuple(int(n) for n in re.findall(r"\d+", text or "")[:3])


def live_key(live: BridgeLive) -> Key | None:
    """Live's Scale as a Key when Scale mode is on and the scale is one the shift rule maps; else None."""
    if not live.scale_mode:
        return None
    name = (live.scale_name or "").strip().lower()
    if name in MAJOR_SCALES:
        return Key(root=live.root_note % 12, mode="major")
    if name in MINOR_SCALES:
        return Key(root=live.root_note % 12, mode="minor")
    return None


def live_state(live: BridgeLive) -> LiveState:
    return LiveState(connected=True, tempo=live.tempo, sig=live.sig, playing=live.playing, song_time=live.song_time,
                     key=live_key(live), scale_mode=live.scale_mode, last_clip_end=live.last_clip_end)


COUNTS = ("tracks", "clips", "locators", "unwarped")

DISCONNECTED = LiveState(connected=False, tempo=None, sig=None, playing=False, song_time=None, key=None,
                         scale_mode=False, last_clip_end=None)


class BridgeClient:
    def __init__(self, host: str = "127.0.0.1", port: int | None = PORT, connect_timeout: float = 0.5, timeout: float = 10.0,
                 libraries: Callable[[], list[Path]] = user_libraries):
        self.host, self.port = host, port
        self.connect_timeout, self.timeout = connect_timeout, timeout
        self._libraries = libraries
        self._ids = itertools.count(1)

    def installed(self) -> bool:
        return any((lib / "Remote Scripts" / SCRIPT).is_dir() for lib in self._libraries())

    def _connect(self) -> socket.socket:
        if self.port is None:  # no bridge (the fake provider without STEMISTA_BRIDGE_PORT)
            raise BridgeDown("missing", "no bridge port is set")
        try:
            return socket.create_connection((self.host, self.port), timeout=self.connect_timeout)
        except OSError:
            raise BridgeDown("missing" if self.installed() else "notInstalled") from None

    def request(self, cmd: str, timeout: float | None = None, **fields) -> dict:
        """One request on its own connection. Raises BridgeDown, or EngineError when the bridge says ok: false."""
        request_id = next(self._ids)
        with self._connect() as sock:
            sock.settimeout(timeout or self.timeout)
            try:
                sock.sendall((json.dumps({"id": request_id, "cmd": cmd, **fields}) + "\n").encode())
                buffer = b""
                while True:
                    chunk = sock.recv(65536)
                    if not chunk:
                        break
                    buffer += chunk
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        if not line.strip():
                            continue
                        try:
                            reply = json.loads(line)
                        except ValueError:
                            raise BridgeDown("incompatible", "the reply is not JSON") from None
                        if not isinstance(reply, dict):
                            raise BridgeDown("incompatible", "the reply is not a JSON object")
                        if reply.get("id") != request_id:
                            continue
                        if reply.get("ok") is True:
                            return reply
                        error = str(reply.get("error", "unknown error"))
                        if error in ("unknown command", "incompatible"):
                            raise BridgeDown("incompatible", f"the bridge answered {error!r} to {cmd}")
                        raise BridgeRefused(cmd, error, reply)
            except (socket.timeout, TimeoutError):
                raise EngineError(f"Live did not answer {cmd} in time",
                                  "Wait until Live finishes what it is doing, then try again.", 504) from None
            except OSError as e:
                raise BridgeDown("missing", str(e)) from None
        raise BridgeDown("incompatible", f"the connection closed before the reply to {cmd}")

    # -- commands ------------------------------------------------------------------------------------------------

    def hello(self, timeout: float = 2.0) -> dict:
        reply = self.request("hello", timeout=timeout)
        if reply.get("name", SCRIPT) != SCRIPT or int(reply.get("protocol", PROTOCOL)) != PROTOCOL:
            raise BridgeDown("incompatible", f"{reply.get('name')} protocol {reply.get('protocol')} answered")
        if version(str(reply.get("version", ""))) < BRIDGE_VERSION:
            raise BridgeDown("incompatible", f"StemistaBridge {reply.get('version')} is older than the engine needs")
        return reply

    def health(self) -> BridgeHealth:
        try:
            reply = self.hello()
        except BridgeDown as down:
            return BridgeHealth(status=down.status, version=None, live=None, fix=FIX[down.status])
        except EngineError as e:
            return BridgeHealth(status="missing", version=None, live=None, fix=e.fix)
        return BridgeHealth(status="connected", version=str(reply.get("version")), live=str(reply.get("live")),
                            fix=None)

    def live_raw(self) -> BridgeLive:
        """Raises BridgeDown."""
        reply = self.request("live", timeout=3.0)
        body = {k: v for k, v in reply.items() if k not in ("id", "ok")}
        try:
            return BridgeLive.model_validate(body)
        except ValueError as e:
            raise BridgeDown("incompatible", f"the live reply does not match: {e}") from None

    def live(self) -> LiveState:
        try:
            return live_state(self.live_raw())
        except (BridgeDown, EngineError):
            return DISCONNECTED

    def apply(self, plan: BridgePlan, timeout: float = 600.0) -> dict:
        """The plan applied in Live: {tracks, clips, locators, unwarped}. A refusal says what was made before it
        (each track whole or gone). Raises BridgeDown or EngineError."""
        try:
            reply = self.request("apply", timeout=timeout, plan=plan.dump())
        except BridgeRefused as refused:
            made = {k: int(refused.reply.get(k, 0) or 0) for k in COUNTS}
            if any(made.values()):
                refused.message += (f" (made {made['tracks']} of {len(plan.tracks)} tracks, {made['clips']} clips, "
                                    f"{made['locators']} locators)")
                refused.args = (refused.message,)
            raise
        return {k: int(reply.get(k, 0)) for k in COUNTS}
