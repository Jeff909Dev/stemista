"""A model download shows on its job (2026-12-13: the first BEST job sat at "SPLIT 20 %" for minutes while the
900 MB BS-RoFormer SW checkpoint arrived, because the worker ignored download bars)."""
from __future__ import annotations

import io
import json
import threading
import time
from contextlib import redirect_stdout

from stemista_engine import worker
from stemista_engine.jobs import JobQueue as Jobs
from stemista_engine.paths import Paths


def test_the_worker_reports_a_model_download_as_the_jobs_detail():
    out = io.StringIO()
    with redirect_stdout(out):
        bar = worker._Bar(total=400 * 2**20, unit="iB")
        for _ in range(4):
            bar.update(100 * 2**20)
        bar.close()
    messages = [json.loads(line) for line in out.getvalue().splitlines()]
    details = [m["detail"] for m in messages if "detail" in m]
    assert details[0]["label"] == "MODEL 100 / 400 MB" and details[0]["progress"] == 0.25
    assert details[-2]["progress"] == 1.0
    assert details[-1] is None  # gone once the file is there
    assert not any("progress" in m for m in messages)  # the separation's own progress does not move


class _Pipeline:
    def __init__(self):
        self.go = threading.Event()

    def run(self, job, state, ctl):
        state("separating")
        ctl.detail({"label": "MODEL 577 / 913 MB", "progress": 0.632})
        self.go.wait(5)
        state("analyzing")
        return "song1"


def test_a_jobs_detail_shows_while_it_lasts_and_clears_on_the_next_state(tmp_path):
    paths = Paths(home=tmp_path, support=tmp_path / "support", logs=tmp_path / "logs")
    pipeline = _Pipeline()
    jobs = Jobs(paths, pipeline)
    jobs.start()
    try:
        job = jobs.submit([("https://youtu.be/x", None)], 4, "best")[0]
        deadline = time.time() + 5
        while time.time() < deadline and jobs.get(job.id).detail is None:
            time.sleep(0.02)
        seen = jobs.get(job.id)
        assert seen.state == "separating"
        assert seen.detail.label == "MODEL 577 / 913 MB" and seen.detail.progress == 0.632
        assert seen.model_dump(by_alias=True)["detail"] == {"label": "MODEL 577 / 913 MB", "progress": 0.632}
        pipeline.go.set()
        while time.time() < deadline and jobs.get(job.id).state != "ready":
            time.sleep(0.02)
        assert jobs.get(job.id).state == "ready" and jobs.get(job.id).detail is None
    finally:
        pipeline.go.set()
        jobs.stop()


def test_the_beat_model_download_is_a_detail_too(tmp_path, monkeypatch):
    """The beat model comes from cloud.cp.jku.at at about 300 kB/s: its 81 MB took minutes at "82 %"."""
    class Response(io.BytesIO):
        headers = {"Content-Length": str(3 * 2**20)}

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(worker.urllib.request, "urlopen", lambda *a, **k: Response(b"x" * 3 * 2**20))
    out = io.StringIO()
    with redirect_stdout(out):
        worker.download("https://example.invalid/final0.ckpt", tmp_path / "final0.ckpt")
    messages = [json.loads(line) for line in out.getvalue().splitlines()]
    assert [m["detail"]["label"] for m in messages[:-1]] == ["MODEL 1 / 3 MB", "MODEL 2 / 3 MB", "MODEL 3 / 3 MB"]
    assert messages[-1] == {"detail": None} and (tmp_path / "final0.ckpt").stat().st_size == 3 * 2**20
