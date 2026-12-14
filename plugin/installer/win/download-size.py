"""What the engine's setup downloads on this machine, per build, measured from engine/uv.lock.

    python plugin/installer/win/download-size.py --uv <uv> --project <engine folder> [--python-dir <dir>] [cpu cuda]

A build named `default` measures the sync without an extra, as the macOS installer runs it.

For each build, `uv sync --frozen --no-dev --python 3.12 --extra <build> --dry-run` against a scratch environment
lists the packages an empty environment gets; each one's wheel for this platform (Python 3.12) is found in the lock
and its size summed, from the lock's `size` or, where the index gave none (the PyTorch index), a HEAD request. The
managed Python's archive is measured with a HEAD request too. --python-dir is where uv keeps its managed Pythons (the
installed engine's AppData\\Local\\Stemista\\python), so no Python downloads. Changes nothing; prints one JSON line
of megabytes. The Windows CI runs it after the install, and README.md quotes it.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import sysconfig
import tempfile
import tomllib
import urllib.request
from pathlib import Path

PLAT = sysconfig.get_platform().replace("-", "_").replace(".", "_")  # win_amd64, macosx_..., linux_x86_64
CP = f"cp{sys.version_info.major}{sys.version_info.minor}"


def norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def fits(filename: str) -> int:
    """0 when the wheel does not run here, else a preference: 2 for this platform, 1 for any."""
    parts = filename[:-4].split("-")
    py, abi, plat = parts[-3], parts[-2], parts[-1]
    if plat == "any":
        rank = 1
    elif PLAT in plat.split(".") or (PLAT.startswith("macosx") and "macosx" in plat):
        rank = 2
    else:
        return 0
    tags = py.split(".")
    if CP in tags or any(t.startswith("py3") or t == "py2.py3" for t in tags):
        return rank
    if abi == "abi3" and any(t.startswith("cp3") and int(t[3:]) <= sys.version_info.minor for t in tags):
        return rank
    return 0


def head_size(url: str) -> int | None:
    try:
        # Some hosts refuse urllib's own User-Agent.
        request = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "download-size/1"})
        with urllib.request.urlopen(request, timeout=30) as r:
            return int(r.headers["Content-Length"])
    except Exception:  # noqa: BLE001 - a size we cannot read is reported as missing
        return None


def planned(uv: str, project: str, build: str, env: dict) -> list[tuple[str, str]]:
    with tempfile.TemporaryDirectory() as scratch:
        run_env = {**env, "UV_PROJECT_ENVIRONMENT": str(Path(scratch) / "venv")}
        extra = [] if build == "default" else ["--extra", build]
        done = subprocess.run([uv, "sync", "--project", project, "--frozen", "--no-dev", "--python", "3.12", *extra,
                               "--dry-run"], capture_output=True, text=True, env=run_env)
    if done.returncode != 0:
        raise SystemExit(f"uv sync --dry-run --extra {build} failed:\n{done.stderr}")
    return re.findall(r"^\s*\+\s+(\S+)==(\S+)", done.stdout + done.stderr, re.M)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--uv", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--python-dir")
    parser.add_argument("builds", nargs="*", default=["cpu", "cuda"])
    args = parser.parse_args()

    env = {k: v for k, v in os.environ.items() if not k.startswith("UV_")}
    env.update(UV_NO_CONFIG="1", UV_NO_PROGRESS="1", UV_PYTHON_PREFERENCE="only-managed")
    if args.python_dir:
        env["UV_PYTHON_INSTALL_DIR"] = args.python_dir
    lock = tomllib.loads((Path(args.project) / "uv.lock").read_text(encoding="utf-8"))
    packages = {(norm(p["name"]), p["version"]): p for p in lock["package"]}

    result: dict[str, float | int | None | list] = {}
    for build in args.builds:
        total, unsized = 0, []
        names = planned(args.uv, args.project, build, env)
        for name, version in names:
            p = packages.get((norm(name), version))
            if p is None:
                unsized.append(f"{name}=={version} (not in the lock)")
                continue
            wheels = sorted((w for w in p.get("wheels", []) if fits(w["url"].rsplit("/", 1)[-1])),
                            key=lambda w: -fits(w["url"].rsplit("/", 1)[-1]))
            artifact = wheels[0] if wheels else p.get("sdist")
            if artifact is None:
                continue  # the editable engine itself
            size = artifact.get("size") or head_size(artifact["url"])
            if size is None:
                unsized.append(f"{name}=={version}")
            else:
                total += size
        result[build] = round(total / 1e6)
        result[f"{build}_packages"] = len(names)
        if unsized:
            result[f"{build}_unsized"] = unsized

    shown = subprocess.run([args.uv, "python", "list", "cpython-3.12", "--only-downloads", "--show-urls",
                            "--output-format", "json"], capture_output=True, text=True, env=env)
    try:
        urls = [e["url"] for e in json.loads(shown.stdout) if (e.get("url") or "").startswith("http")]
        size = head_size(urls[0]) if urls else None
        result["python"] = round(size / 1e6) if size else None
    except ValueError:
        result["python"] = None
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
