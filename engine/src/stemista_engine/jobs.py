"""The job queue: one worker, FIFO, states queued -> downloading -> separating -> analyzing -> ready | failed |
canceled, progress 0..1 within each state, persisted in Application Support/jobs.json on every state change.

After a restart, a job that was running when the engine stopped is queued again at the front, from scratch (its
partial folder was never registered as a song), once: a job interrupted twice comes back failed, so a job that
crashes the engine cannot loop. Queued jobs stay queued in their order.
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass

from .errors import Canceled, EngineError, conflict, not_found
from .files import new_id, now, read_json, write_json
from .models import Job, JobDetail
from .paths import Paths
from .pipeline import Pipeline
from .providers import Control

log = logging.getLogger("stemista.jobs")
RUNNING = ("downloading", "separating", "analyzing")
FINAL = ("ready", "failed", "canceled")
INTERRUPTED_TWICE = "The engine stopped twice while running this job; retry it"
KEEP = 200  # rows kept in jobs.json


@dataclass
class Row:
    job: Job
    seq: int
    paste: int  # the seq of the first job added with it
    attempts: int = 0  # times the engine stopped while it ran
    cancel: bool = False


class JobQueue:
    def __init__(self, paths: Paths, pipeline: Pipeline):
        self.paths = paths
        self.pipeline = pipeline
        self._lock = threading.RLock()
        self._wake = threading.Condition(self._lock)
        self._rows: dict[str, Row] = {}
        self._queue: list[str] = []
        self._seq = 0
        self._running: str | None = None
        self._stop = False
        self._thread: threading.Thread | None = None
        self._load()

    # -- persistence ---------------------------------------------------------------------------------------------

    def _load(self) -> None:
        data = read_json(self.paths.jobs, {}) or {}
        front: list[str] = []
        for saved in data.get("jobs", []):
            try:
                job = Job.model_validate(saved["job"])
            except (KeyError, ValueError):
                continue
            seq = int(saved.get("seq", 0))
            row = Row(job=job, seq=seq, paste=int(saved.get("paste", seq)), attempts=int(saved.get("attempts", 0)))
            self._seq = max(self._seq, row.seq)
            if job.state in RUNNING:
                row.attempts += 1
                if row.attempts >= 2:
                    row.job = job.model_copy(update={"state": "failed", "progress": 0.0, "error": INTERRUPTED_TWICE})
                else:
                    row.job = job.model_copy(update={"state": "queued", "progress": 0.0})
                    front.append(job.id)
            self._rows[job.id] = row
        queued = [i for i in data.get("queue", []) if i in self._rows and self._rows[i].job.state == "queued"]
        self._queue = front + [i for i in queued if i not in front]
        self._queue += [i for i, r in self._rows.items() if r.job.state == "queued" and i not in self._queue]
        if self._rows:
            self._save()

    def _save(self) -> None:
        rows = sorted(self._rows.values(), key=lambda r: r.seq)[-KEEP:]
        try:
            write_json(self.paths.jobs, {"queue": list(self._queue), "jobs": [
                {"job": r.job.dump(), "seq": r.seq, "paste": r.paste, "attempts": r.attempts} for r in rows]})
        except OSError as e:
            log.warning("could not save %s: %s", self.paths.jobs, e)

    # -- reading -------------------------------------------------------------------------------------------------

    def _view(self, row: Row) -> Job:
        position = self._queue.index(row.job.id) + 1 if row.job.id in self._queue else None
        return row.job.model_copy(update={"position": position})

    def list(self) -> list[Job]:
        """The newest paste first, each one's songs in their order: a playlist starts by the song being split."""
        with self._lock:
            return [self._view(r) for r in sorted(self._rows.values(), key=lambda r: (-r.paste, r.seq))]

    def get(self, job_id: str) -> Job:
        with self._lock:
            row = self._rows.get(job_id)
            if row is None:
                raise not_found(f"Job {job_id}")
            return self._view(row)

    @property
    def busy(self) -> bool:
        return self._running is not None

    # -- changes -------------------------------------------------------------------------------------------------

    def submit(self, items: list[tuple[str, str | None]], layout: int, quality: str) -> list[Job]:
        with self._lock:
            created = []
            paste = self._seq + 1
            for url, title in items:
                self._seq += 1
                job = Job(id=new_id(), url=url, title=title, state="queued", progress=0.0, position=None, error=None,
                          song_id=None, layout=layout, quality=quality, created_at=now())
                self._rows[job.id] = Row(job=job, seq=self._seq, paste=paste)
                self._queue.append(job.id)
                created.append(job.id)
            self._save()
            self._wake.notify_all()
            return [self._view(self._rows[i]) for i in created]

    def _update(self, job_id: str, persist: bool = False, **changes) -> None:
        with self._lock:
            row = self._rows.get(job_id)
            if row is None:
                return
            row.job = row.job.model_copy(update=changes)
            if persist:
                self._save()

    def retry(self, job_id: str) -> Job:
        with self._lock:
            row = self._rows.get(job_id)
            if row is None:
                raise not_found(f"Job {job_id}")
            if row.job.state not in ("failed", "canceled"):
                raise conflict(f"Job {job_id} is {row.job.state}", "Only a failed or canceled job can be retried.")
            row.job = row.job.model_copy(update={"state": "queued", "progress": 0.0, "error": None, "song_id": None})
            row.attempts = 0
            row.cancel = False
            self._queue.append(job_id)
            self._save()
            self._wake.notify_all()
            return self._view(row)

    def delete(self, job_id: str) -> None:
        """Cancels the job when it runs or waits, and removes its row (a ready job's song stays)."""
        with self._lock:
            row = self._rows.pop(job_id, None)
            if row is None:
                raise not_found(f"Job {job_id}")
            row.cancel = True
            if job_id in self._queue:
                self._queue.remove(job_id)
            self._save()

    def clear_done(self) -> list[Job]:
        with self._lock:
            for job_id in [i for i, r in self._rows.items() if r.job.state in ("ready", "canceled")]:
                del self._rows[job_id]
            self._save()
            return self.list()

    # -- the worker ----------------------------------------------------------------------------------------------

    def start(self) -> None:
        self._stop = False
        self._thread = threading.Thread(target=self._work, name="stemista-jobs", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 10.0) -> None:
        with self._lock:
            self._stop = True
            if self._running and self._running in self._rows:
                self._rows[self._running].cancel = True
            self._wake.notify_all()
        if self._thread:
            self._thread.join(timeout)

    def wait_idle(self, timeout: float = 60.0) -> bool:
        """Until nothing is queued or running (tests)."""
        import time
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                if not self._queue and self._running is None:
                    return True
            time.sleep(0.02)
        return False

    def _work(self) -> None:
        while True:
            with self._lock:
                while not self._queue and not self._stop:
                    self._wake.wait()
                if self._stop:
                    return
                job_id = self._queue.pop(0)
                row = self._rows[job_id]
                self._running = job_id
                job = row.job
            try:
                self._run(job_id, row, job)
            except Exception:  # a bug: the job fails instead of the worker dying
                log.exception("job %s crashed", job_id)
            finally:
                with self._lock:
                    self._running = None

    def _run(self, job_id: str, row: Row, job: Job) -> None:
        def state(name: str) -> None:
            if row.cancel:
                raise Canceled()
            self._update(job_id, persist=True, state=name, progress=0.0, detail=None)

        def detail(d: dict | None) -> None:
            self._update(job_id, detail=None if d is None else JobDetail.model_validate(d))

        ctl = Control(on_progress=lambda p: self._update(job_id, progress=round(p, 3)),
                      on_title=lambda t: self._update(job_id, persist=True, title=t),
                      canceled=lambda: row.cancel, on_detail=detail)
        try:
            song_id = self.pipeline.run(job, state, ctl)
        except Canceled:
            self._update(job_id, persist=True, state="canceled", progress=0.0, detail=None)
            return
        except EngineError as e:
            log.warning("job %s failed: %s", job_id, e.message)
            message = e.message + (f". {e.fix}" if e.fix else "")
            self._update(job_id, persist=True, state="failed", progress=0.0, error=message, detail=None)
            return
        except Exception as e:
            log.exception("job %s failed", job_id)
            self._update(job_id, persist=True, state="failed", progress=0.0, error=f"{type(e).__name__}: {e}", detail=None)
            return
        if row.cancel:  # deleted while finishing: the song exists, the row is gone
            return
        self._update(job_id, persist=True, state="ready", progress=1.0, song_id=song_id, detail=None)
