"""A fake StemistaBridge on an ephemeral port, answering the protocol of shared/engine-api.ts (hello, live, apply).
It records every request. Tests never connect to the real 9881."""
from __future__ import annotations

import copy
import json
import socketserver
import threading

LIVE = {"tempo": 124.0, "sig": [4, 4], "playing": False, "songTime": 37.5, "rootNote": 0, "scaleName": "Minor",
        "scaleMode": True, "lastClipEnd": 61.25}


class FakeBridge:
    def __init__(self, version: str = "0.1.0", garbage: bool = False, name: str = "StemistaBridge"):
        self.version = version
        self.name = name
        self.garbage = garbage
        self.live = copy.deepcopy(LIVE)
        self.requests: list[dict] = []
        self.refuse: dict[str, dict] = {}  # cmd -> the ok:false reply's fields
        self.hold: set[str] = set()  # commands left unanswered
        self._stopped = threading.Event()
        owner = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                for line in self.rfile:
                    if owner.garbage:
                        self.wfile.write(b"HTTP/1.1 400 Bad Request\r\n\r\n")
                        return
                    request = json.loads(line)
                    owner.requests.append(request)
                    if request.get("cmd") in owner.hold:
                        owner._stopped.wait(5)
                        return
                    self.wfile.write((json.dumps(owner.answer(request)) + "\n").encode())

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.server = Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        assert self.port != 9881
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def plans(self) -> list[dict]:
        return [r["plan"] for r in self.requests if r.get("cmd") == "apply"]

    def answer(self, request: dict) -> dict:
        rid, cmd = request.get("id"), request.get("cmd")
        if cmd in self.refuse:
            return {"id": rid, "ok": False, **self.refuse[cmd]}
        if cmd == "hello":
            return {"id": rid, "ok": True, "name": self.name, "version": self.version, "protocol": 1, "live": "12.3.2"}
        if cmd == "live":
            return {"id": rid, "ok": True, **self.live}
        if cmd == "apply":
            plan = request["plan"]
            unwarped = 0
            return {"id": rid, "ok": True, "tracks": len(plan["tracks"]),
                    "clips": len(plan["tracks"]), "locators": len(plan["locators"]), "unwarped": unwarped}
        return {"id": rid, "ok": False, "error": "unknown command"}

    def stop(self) -> None:
        self._stopped.set()
        self.server.shutdown()
        self.server.server_close()
