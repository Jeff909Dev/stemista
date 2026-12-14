"""`python -m stemista_engine` as the plugin starts it: STEMISTA_PORT, the fake provider, a temp home, no bridge."""
import os
import socket
import subprocess
import sys
import time

import httpx


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_the_engine_process_answers_and_a_second_one_exits(tmp_path):
    port = free_port()
    home = tmp_path / "José Ñ Łukasz"  # as a Windows user name can be; Ł is in no Western code page
    env = {**os.environ, "STEMISTA_PORT": str(port), "STEMISTA_PROVIDER": "fake", "STEMISTA_HOME": str(home),
           "PYTHONUNBUFFERED": "1"}
    env.pop("STEMISTA_BRIDGE_PORT", None)
    log = open(tmp_path / "engine.log", "wb")
    proc = subprocess.Popen([sys.executable, "-m", "stemista_engine"], env=env, stdout=log, stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL)
    try:
        health = None
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                health = httpx.get(f"http://127.0.0.1:{port}/health", timeout=2).json()
                break
            except httpx.HTTPError:
                time.sleep(0.1)
        assert health and health["ok"] is True and health["models"]["ready"] is True
        assert health["bridge"]["status"] == "missing"  # the fake provider never looks for Live on 9881
        second = subprocess.run([sys.executable, "-m", "stemista_engine"], env=env, capture_output=True, timeout=30)
        assert second.returncode == 3
        logged = (tmp_path / "engine.log").read_bytes().decode("utf-8")  # its first line names its folder
        assert "Łukasz" in logged and "Logging error" not in logged
    finally:
        proc.terminate()
        proc.wait(10)
        log.close()
