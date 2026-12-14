"""stemista-engine: the HTTP API of shared/engine-api.ts on 127.0.0.1:9882.

Binding the port is the single-instance lock: a second engine finds it taken and exits with code 3.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import errno
import logging
import os
import socket
import sys

import uvicorn
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import __version__, audio
from .engine import Engine, build_engine
from .paths import default_paths, log_hint
from .errors import EngineError
from .models import (ClipRequest, GridFix, JobsPage, JobsRequest, KeyFix, Model, OkReply, PeaksReply, RenderRequest,
                     SendRequest, Settings, SongsPage, StemId)

log = logging.getLogger("stemista.server")
PORT = 9882
# The plugin and the installer call 127.0.0.1. A web page that rebinds its own domain to 127.0.0.1 still sends that
# domain as Host, so anything else is refused. "testserver" is FastAPI's TestClient.
HOSTS = ["127.0.0.1", "localhost", "testserver"]


def reply(model: Model, status: int = 200) -> JSONResponse:
    return JSONResponse(model.dump(), status_code=status)


def create_app(engine: Engine) -> FastAPI:
    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        engine.jobs.start()
        try:
            yield
        finally:
            await asyncio.to_thread(engine.jobs.stop)

    app = FastAPI(title="stemista-engine", lifespan=lifespan)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=HOSTS)
    app.state.engine = engine
    run = asyncio.to_thread

    @app.exception_handler(EngineError)
    async def engine_error(request: Request, e: EngineError):
        return JSONResponse(e.body(), status_code=e.status)

    @app.exception_handler(RequestValidationError)
    async def invalid(request: Request, e: RequestValidationError):
        first = e.errors()[0] if e.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ()) if p not in ("body", "query"))
        return JSONResponse({"error": f"{where}: {first.get('msg', 'invalid')}"}, status_code=400)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, e: StarletteHTTPException):
        return JSONResponse({"error": str(e.detail)}, status_code=e.status_code)

    @app.exception_handler(Exception)
    async def crash(request: Request, e: Exception):
        log.exception("unhandled error on %s", request.url.path)
        return JSONResponse({"error": f"{type(e).__name__}: {e}",
                             "fix": f"See {log_hint()} and report it."}, status_code=500)

    @app.get("/health")
    async def health():
        return reply(await run(engine.health))

    @app.get("/live")
    async def live():
        return reply(await run(engine.bridge.live))

    @app.get("/settings")
    async def get_settings():
        return reply(engine.settings.get())

    @app.put("/settings")
    async def put_settings(body: Settings):
        return reply(await run(engine.put_settings, body))

    @app.post("/jobs")
    async def submit(body: JobsRequest):
        return reply(JobsPage(jobs=await run(engine.submit, body)))

    @app.get("/jobs")
    async def jobs():
        return reply(JobsPage(jobs=engine.jobs.list()))

    @app.post("/jobs/clear-done")
    async def clear_done():
        return reply(JobsPage(jobs=engine.jobs.clear_done()))

    @app.post("/jobs/{job_id}/retry")
    async def retry(job_id: str):
        return reply(engine.jobs.retry(job_id))

    @app.delete("/jobs/{job_id}")
    async def delete(job_id: str):
        engine.jobs.delete(job_id)
        return reply(OkReply(ok=True))

    @app.get("/songs")
    async def songs():
        return reply(SongsPage(songs=await run(engine.songs.list)))

    @app.get("/songs/{song_id}")
    async def song(song_id: str):
        return reply(await run(engine.songs.get, song_id))

    @app.patch("/songs/{song_id}/grid")
    async def grid(song_id: str, body: GridFix):
        return reply(await run(engine.fix_grid, song_id, body.op))

    @app.patch("/songs/{song_id}/key")
    async def key(song_id: str, body: KeyFix):
        return reply(await run(engine.fix_key, song_id, body.key))

    @app.post("/songs/{song_id}/render")
    async def render(song_id: str, body: RenderRequest):
        _, made = await run(engine.render, song_id, body)
        return reply(made)

    @app.post("/songs/{song_id}/send")
    async def send(song_id: str, body: SendRequest):
        return reply(await run(engine.send, song_id, body))

    @app.post("/songs/{song_id}/clips")
    async def clips(song_id: str, body: ClipRequest):
        return reply(await run(engine.clips, song_id, body))

    @app.get("/songs/{song_id}/peaks")
    async def peaks(song_id: str, stem: StemId, points: int = 2048, renderId: str | None = None):
        return reply(PeaksReply(peaks=await run(engine.peaks, song_id, stem, points, renderId)))

    return app


# A port in use: EADDRINUSE, or on Windows the Winsock code CPython keeps as errno (10048).
IN_USE = {errno.EADDRINUSE, getattr(errno, "WSAEADDRINUSE", errno.EADDRINUSE)}


def bind(host: str, port: int) -> socket.socket | None:
    """The listening socket, or None when another engine holds the port."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind((host, port))
    except OSError as e:
        sock.close()
        if e.errno in IN_USE:
            return None
        raise
    sock.listen(64)
    sock.set_inheritable(True)
    return sock


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="stemista-engine")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("STEMISTA_PORT", PORT)))
    args = parser.parse_args(argv)
    if sys.platform == "win32":  # the plugin sends stdout to engine.log: UTF-8, not the PC's code page, so a
        for stream in (sys.stdout, sys.stderr):  # title in any script is logged, never a UnicodeEncodeError
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    log.info("stemista-engine %s in %s", __version__, default_paths().support)
    os.environ["PATH"] = audio.tool_path(default_paths().support)  # Live's PATH has no ffmpeg by name
    log.info("PATH for the engine's programs: %s", os.environ["PATH"])
    sock = bind(args.host, args.port)
    if sock is None:
        log.info("another engine already answers on %s:%s; exiting", args.host, args.port)
        sys.exit(3)
    config = uvicorn.Config(create_app(build_engine()), log_level="info", access_log=False)
    uvicorn.Server(config).run(sockets=[sock])


if __name__ == "__main__":
    main()
