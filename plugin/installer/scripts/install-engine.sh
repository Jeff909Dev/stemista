#!/bin/bash
# Usage: install-engine.sh <home> <user> [<engine folder>]
#
# Sets up Stemista's engine for <user>, after the engine payload landed in
# /Library/Application Support/Stemista/engine (its source, the universal stemista-render and the
# pinned uv in bin/uv):
#
#   1. uv creates the engine's environment in <home>/Library/Application Support/Stemista/engine-venv
#      from the payload's uv.lock (--frozen, no dev tools), with a Python 3.12 that uv manages and
#      keeps in .../Stemista/python. Its downloads cache in <home>/Library/Caches/Stemista/uv. The
#      engine itself installs editable, so it runs from the payload, where it finds stemista-render.
#   2. The environment's Python writes <home>/Library/Application Support/Stemista/engine.json, as
#      `python -m stemista_engine.launch install` does in a checkout: how the plugin starts the engine.
#   3. An engine still running from this environment stops, so the plugin starts the new one.
#
# Everything runs as <user> (with sudo when run as root), with a clean environment. The separation
# and beat models are not downloaded here: the first job does it, as in a checkout.
#
# When the engine cannot be set up (no internet, an Intel Mac, macOS older than 15), the install
# still succeeds: unless a working engine.json is already there, engine.json says why in its `error`
# field, which the plugin shows in the UI (plugin/src/engine/EngineClient.cpp). Exits 0 when the
# engine is set up, 1 when not; postinstall-engine ignores the status. Logs to stdout (Installer's
# /var/log/install.log) and to <home>/Library/Logs/Stemista/install.log.
#
# STEMISTA_INSTALL_MACHINE="<arch> <macOS version>" stands in for this Mac (tests only), and
# STEMISTA_INSTALL_UV_CACHE for the uv cache (the engine e2e test reuses the developer's).
# Runs on macOS's /bin/bash 3.2.
set -uo pipefail

home="${1%/}"
user="$2"
engine="${3:-/Library/Application Support/Stemista/engine}"
support="$home/Library/Application Support/Stemista"
venv="$support/engine-venv"
logs="$home/Library/Logs/Stemista"
logfile="$logs/install.log"
uv="$engine/bin/uv"
cache="${STEMISTA_INSTALL_UV_CACHE:-$home/Library/Caches/Stemista/uv}"

log() {
  echo "Stemista engine: $*"
  if [ -d "$logs" ]; then echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$logfile" 2>/dev/null || true; fi
}

# Runs a command as <user>, in <home>, with nothing of Installer's environment but a plain PATH.
as_user() {
  if [ "$(id -u)" = 0 ]; then
    /usr/bin/sudo -u "$user" -H /usr/bin/env -i HOME="$home" USER="$user" LOGNAME="$user" \
      PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 "$@"
  else
    /usr/bin/env -i HOME="$home" USER="$(id -un)" LOGNAME="$(id -un)" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 "$@"
  fi
}

# engine.json points at a Python that runs: the engine works, whatever this run manages.
engine_json_works() {
  local python
  python=$(/usr/bin/plutil -extract python raw -o - "$support/engine.json" 2>/dev/null) || return 1
  [ -n "$python" ] && [ -x "$python" ]
}

# Leaves the reason in engine.json for the plugin, unless a working engine.json is there.
not_set_up() {
  log "not set up: $1"
  if engine_json_works; then
    log "keeping $support/engine.json, whose engine still works"
  else
    as_user /bin/sh -c 'printf "{\"error\": \"%s\"}\n" "$1" >"$2"' sh "$1" "$support/engine.json" ||
      log "could not write $support/engine.json"
  fi
  exit 1
}

if [ ! -x "$uv" ] || [ ! -f "$engine/pyproject.toml" ] || [ ! -f "$engine/uv.lock" ]; then
  log "no engine payload at $engine"
  exit 1
fi

as_user /bin/mkdir -p "$support" "$logs" || { log "could not create $support"; exit 1; }
# Created as <user> before this script appends to it as root, so the log stays theirs.
as_user /usr/bin/touch "$logfile" || true
log "setting up the engine for $user in $venv"

# The engine's wheels: torch has Apple silicon builds only, from macOS 14, and essentia's start at 15.
machine="${STEMISTA_INSTALL_MACHINE:-}"
if [ -z "$machine" ]; then
  arm64=$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || echo 0)
  [ "$arm64" = 1 ] && arch=arm64 || arch=x86_64
  machine="$arch $(/usr/bin/sw_vers -productVersion 2>/dev/null || echo 0)"
fi
arch=${machine%% *}
macos=${machine#* }
if [ "$arch" != arm64 ] || [ "${macos%%.*}" -lt 15 ] 2>/dev/null; then
  not_set_up "Stemista's engine needs a Mac with Apple silicon and macOS 15 or later (this one is $arch with macOS $macos). The plug-in still plays stems made on another Mac."
fi

# 1. The environment. Offline, uv fails within seconds.
if ! as_user /usr/bin/env UV_PROJECT_ENVIRONMENT="$venv" UV_PYTHON_INSTALL_DIR="$support/python" UV_CACHE_DIR="$cache" \
  UV_PYTHON_PREFERENCE=only-managed UV_NO_CONFIG=1 UV_NO_PROGRESS=1 \
  "$uv" sync --project "$engine" --frozen --no-dev --python 3.12 >>"$logfile" 2>&1; then
  not_set_up "Stemista's engine is not installed: the installer could not download its Python packages (about 460 MB). Connect this Mac to the internet and run the Stemista installer again. Details: ~/Library/Logs/Stemista/install.log"
fi
python="$venv/bin/python"

# 2. engine.json, written by the engine's own launcher, after a check that the engine imports.
if ! as_user "$python" -c "import stemista_engine.server, imageio_ffmpeg, deno" >>"$logfile" 2>&1; then
  not_set_up "Stemista's engine does not start: its environment is incomplete. Run the Stemista installer again. Details: ~/Library/Logs/Stemista/install.log"
fi
if ! as_user "$python" -m stemista_engine.launch install >>"$logfile" 2>&1; then
  not_set_up "Stemista's engine could not write its settings. Run the Stemista installer again. Details: ~/Library/Logs/Stemista/install.log"
fi

# 3. An engine of this environment that still runs the code it started with.
for pid in $(/usr/bin/pgrep -u "$user" -f stemista_engine 2>/dev/null); do
  command=$(/bin/ps -o command= -p "$pid" 2>/dev/null || true)
  case "$command" in
    *"$python -m stemista_engine"*)
      log "stopping the engine that was running (pid $pid), so the plugin starts the new one"
      /bin/kill "$pid" 2>/dev/null || true
      ;;
  esac
done

log "set up: $support/engine.json"
exit 0
