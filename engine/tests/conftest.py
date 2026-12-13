import os
import shutil
import tempfile
from pathlib import Path

import pytest

# Never the real home: everything the engine writes goes under a temporary STEMISTA_HOME, set before any engine
# module reads it, and the fake provider (no network, no models).
_HOME = Path(tempfile.mkdtemp(prefix="stemista-test-home-"))
os.environ["STEMISTA_HOME"] = str(_HOME)
os.environ["STEMISTA_PROVIDER"] = "fake"
os.environ.pop("STEMISTA_MODELS", None)

from stemista_engine import tool  # noqa: E402

GOLDEN = Path(__file__).resolve().parents[2] / "shared" / "golden"


def pytest_sessionfinish(session, exitstatus):
    shutil.rmtree(_HOME, ignore_errors=True)


@pytest.fixture(scope="session")
def render_tool():
    return tool.build(quiet=True)


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A fresh STEMISTA_HOME for one test."""
    monkeypatch.setenv("STEMISTA_HOME", str(tmp_path / "home"))
    return tmp_path / "home"
