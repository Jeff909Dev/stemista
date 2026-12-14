import os
import shutil
import tempfile
from pathlib import Path

import pytest

# Never the real home: everything the engine writes goes under a temporary STEMISTA_HOME, set before any engine
# module reads it, and the fake provider (no network, no models).
_HOME = Path(tempfile.mkdtemp(prefix="stemista test José Ñ Łukasz-"))  # a user name with a space and accents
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
    """A fresh STEMISTA_HOME for one test, named like a user with a space and letters outside any Windows code page (José Ñ Łukasz: every path
    the engine writes, passes to a program or puts in engine.json goes through it)."""
    monkeypatch.setenv("STEMISTA_HOME", str(tmp_path / "José Ñ Łukasz home"))
    return tmp_path / "José Ñ Łukasz home"
