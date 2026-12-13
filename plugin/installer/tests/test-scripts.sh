#!/bin/bash
# Tests install-bridge.sh, install-engine.sh and remove-previous.sh against fake homes and volumes
# in a fresh folder under $TMPDIR. Never touches the real home, /Library or a real User Library.
# Run with `npm run installer:test`. STEMISTA_ENGINE_E2E=1 adds a run of install-engine.sh with the
# real uv against the real engine (it downloads what the developer's uv cache lacks).
set -euo pipefail

scripts="$(cd "$(dirname "$0")/../scripts" && pwd)"
root=$(mktemp -d "${TMPDIR:-/tmp}/stemista-installer-test.XXXXXX")
# The engine e2e leaves read-only folders, as the payload is for a user.
trap 'chmod -R u+w "$root" 2>/dev/null; rm -rf "$root"' EXIT
failed=0

pass() { echo "ok   $1"; }
fail() { echo "FAIL $1: $2"; failed=1; }

# The bridge the tests install: two files, one in a subfolder, so a shallow copy shows up.
bridge="$root/payload/StemistaBridge"
mkdir -p "$bridge/lib"
echo 'BRIDGE_VERSION = "test"' >"$bridge/__init__.py"
echo 'helper = 1' >"$bridge/lib/helper.py"

# live_prefs <home> <Live folder> <ProjectPath> <ProjectName>: a Library.cfg shaped like Live 12.3's.
live_prefs() {
  mkdir -p "$1/Library/Preferences/Ableton/$2"
  cat >"$1/Library/Preferences/Ableton/$2/Library.cfg" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12300" SchemaChangeCount="1" Creator="Ableton Live 12.3.2">
	<ContentLibrary>
		<UserLibrary>
			<LibraryProject Id="0">
				<ProjectLocation />
				<ProjectName Value="$4" />
				<ProjectPath Value="$3" />
			</LibraryProject>
		</UserLibrary>
	</ContentLibrary>
</Ableton>
EOF
}

install() { /bin/bash "$scripts/install-bridge.sh" "$1" "$(id -un)" "$bridge" >"$root/log" 2>&1; }

# same_as_bridge <name> <Remote Scripts folder>: its StemistaBridge is an exact copy of the payload.
same_as_bridge() {
  if diff -r "$bridge" "$2/StemistaBridge" >/dev/null 2>&1; then pass "$1"; else fail "$1" "$2/StemistaBridge differs from the payload"; fi
}

tree() { (cd "$1" && find . | LC_ALL=C sort); }

# --- Two Live 12 prefs folders: one custom library on a path with spaces, one default ----------
home="$root/two-lives/home/Sam Producer"
drive="$root/two-lives/Volumes/Sample Drive/Ableton Stuff"
mkdir -p "$home/Music/Ableton" "$drive"
live_prefs "$home" "Live 12.3.2" "$drive" "My User Library"
live_prefs "$home" "Live 12.2.7" "$home/Music/Ableton" "User Library"
live_prefs "$home" "Live 12.0b20" "$drive/" "My User Library" # same library, trailing slash
live_prefs "$home" "Live 12.1" "$root/two-lives/Volumes/Unplugged" "User Library"
mkdir -p "$home/Music/Ableton/User Library/Remote Scripts/AbletonMCP"
echo mcp >"$home/Music/Ableton/User Library/Remote Scripts/AbletonMCP/__init__.py"
if install "$home"; then pass "two lives: exit 0"; else fail "two lives" "exit $?: $(cat "$root/log")"; fi
same_as_bridge "two lives: custom library" "$drive/My User Library/Remote Scripts"
same_as_bridge "two lives: default library" "$home/Music/Ableton/User Library/Remote Scripts"
n=$(grep -c "installed in" "$root/log" || true)
[ "$n" = 2 ] && pass "two lives: each library once" || fail "two lives: each library once" "installed $n times"
[ -f "$home/Music/Ableton/User Library/Remote Scripts/AbletonMCP/__init__.py" ] &&
  pass "two lives: other Remote Scripts untouched" || fail "two lives: other Remote Scripts untouched" "AbletonMCP is gone"
[ ! -e "$root/two-lives/Volumes/Unplugged" ] &&
  pass "two lives: unmounted drive skipped" || fail "two lives: unmounted drive skipped" "created $root/two-lives/Volumes/Unplugged"

# --- Rerun: same tree, no temp folders, even after a run that stopped halfway -------------------
before=$(tree "$root/two-lives")
mkdir -p "$drive/My User Library/Remote Scripts/.StemistaBridge.new.123" "$drive/My User Library/Remote Scripts/.StemistaBridge.old.456"
if install "$home"; then pass "rerun: exit 0"; else fail "rerun" "exit $?: $(cat "$root/log")"; fi
after=$(tree "$root/two-lives")
[ "$before" = "$after" ] && pass "rerun: same tree" || fail "rerun: same tree" "$(diff <(echo "$before") <(echo "$after"))"
leftovers=$(find "$root/two-lives" -name '.StemistaBridge.*')
[ -z "$leftovers" ] && pass "rerun: no temp folders" || fail "rerun: no temp folders" "$leftovers"

# --- No prefs at all: the default User Library, created --------------------------------------
home="$root/no-prefs/home/new user"
mkdir -p "$home"
if install "$home"; then pass "no prefs: exit 0"; else fail "no prefs" "exit $?: $(cat "$root/log")"; fi
same_as_bridge "no prefs: default library" "$home/Music/Ableton/User Library/Remote Scripts"

# --- An older StemistaBridge with an extra file is replaced, not merged; bytecode never ships ---
home="$root/upgrade/home/producer"
old="$home/Music/Ableton/User Library/Remote Scripts/StemistaBridge"
mkdir -p "$old/__pycache__"
echo 'BRIDGE_VERSION = "old"' >"$old/__init__.py"
echo stale >"$old/removed_in_new_version.py"
echo stale >"$old/__pycache__/__init__.cpython-311.pyc"
if install "$home"; then pass "upgrade: exit 0"; else fail "upgrade" "exit $?: $(cat "$root/log")"; fi
same_as_bridge "upgrade: old copy replaced" "$home/Music/Ableton/User Library/Remote Scripts"

# --- No bridge payload: fails instead of installing nothing -----------------------------------
if /bin/bash "$scripts/install-bridge.sh" "$home" "$(id -un)" "$root/missing" >/dev/null 2>&1; then
  fail "missing payload" "exit 0"
else
  pass "missing payload: fails"
fi

# --- remove-previous.sh: the target bundle and the development copy -------------------------
volume="$root/remove/volume"
home="$root/remove/home/producer"
for base in "$volume" "$home"; do
  mkdir -p "$base/Library/Audio/Plug-Ins/VST3/Stemista.vst3/Contents" "$base/Library/Audio/Plug-Ins/VST3/Other.vst3"
done
out=$(/bin/sh "$scripts/remove-previous.sh" "$volume/" "Library/Audio/Plug-Ins/VST3/Stemista.vst3" "$home")
if [ ! -e "$volume/Library/Audio/Plug-Ins/VST3/Stemista.vst3" ] && [ ! -e "$home/Library/Audio/Plug-Ins/VST3/Stemista.vst3" ] &&
  [ -d "$volume/Library/Audio/Plug-Ins/VST3/Other.vst3" ] && [ -d "$home/Library/Audio/Plug-Ins/VST3/Other.vst3" ]; then
  pass "remove-previous: both copies gone, neighbours kept"
else
  fail "remove-previous" "$(tree "$root/remove")"
fi
n=$(echo "$out" | grep -c "removing" || true)
[ "$n" = 2 ] && pass "remove-previous: logs each removal" || fail "remove-previous: logs each removal" "$out"
if out=$(/bin/sh "$scripts/remove-previous.sh" "$volume" "Library/Audio/Plug-Ins/VST3/Stemista.vst3" "") && [ -z "$out" ]; then
  pass "remove-previous: nothing to remove, exit 0"
else
  fail "remove-previous: nothing to remove" "$out"
fi


# --- The payload's bytecode never reaches a User Library -------------------------------------
dirty="$root/dirty/StemistaBridge"
mkdir -p "$dirty/__pycache__"
cp "$bridge/__init__.py" "$dirty/"
echo stale >"$dirty/__pycache__/__init__.cpython-312.pyc"
home="$root/dirty/home/producer"
mkdir -p "$home"
/bin/bash "$scripts/install-bridge.sh" "$home" "$(id -un)" "$dirty" >"$root/log" 2>&1
got="$home/Music/Ableton/User Library/Remote Scripts/StemistaBridge"
if [ -f "$got/__init__.py" ] && [ ! -e "$got/__pycache__" ]; then pass "bytecode: left out"; else fail "bytecode" "$(tree "$got")"; fi

# --- install-engine.sh with fake uv binaries ---------------------------------------------------
# engine_payload <dir> <uv body>: an engine payload whose bin/uv runs <uv body> (bash). Each fake uv
# notes its arguments and environment in <dir>/uv.calls; the one that syncs makes a fake Python in
# the environment, which writes engine.json as stemista_engine.launch does.
engine_payload() {
  mkdir -p "$1/bin" "$1/src/stemista_engine"
  echo '[project]' >"$1/pyproject.toml"
  echo 'version = 1' >"$1/uv.lock"
  {
    echo '#!/bin/bash'
    echo "calls='$1/uv.calls'"
    echo 'echo "ARGS $*" >>"$calls"; env | sort | sed "s/^/ENV /" >>"$calls"'
    echo "$2"
  } >"$1/bin/uv"
  chmod +x "$1/bin/uv"
}

syncs='if [ "$1" != sync ]; then exit 2; fi
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
cat >"$UV_PROJECT_ENVIRONMENT/bin/python" <<"PY"
#!/bin/bash
if [ "$1" = -m ] && [ "$2" = stemista_engine.launch ] && [ "$3" = install ]; then
  printf "{\"python\": \"%s\", \"args\": [\"-m\", \"stemista_engine\"], \"module\": \"stemista_engine\", \"port\": 9882}\n" "$0" \
    >"$HOME/Library/Application Support/Stemista/engine.json"
fi
exit 0
PY
chmod +x "$UV_PROJECT_ENVIRONMENT/bin/python"'
offline='echo "error: Failed to fetch: https://pypi.org/simple/torch/ (dns error: failed to lookup address)" >&2; exit 2'

payload_ok="$root/engine/ok"
payload_offline="$root/engine/offline"
engine_payload "$payload_ok" "$syncs"
engine_payload "$payload_offline" "$offline"

# install_engine <home> <payload> <machine>: install-engine.sh as Installer runs it, with a variable
# of the caller's that must not reach uv.
install_engine() {
  STEMISTA_INSTALL_MACHINE="$3" LEAKED_FROM_INSTALLER=1 /bin/bash "$scripts/install-engine.sh" "$1" "$(id -un)" "$2" >"$root/log" 2>&1
}
# A missing key prints nothing. macOS 15's plutil writes its "no value at that key path" error to stdout, so
# keep the output only when the extract succeeds.
json_field() { local value; value=$(/usr/bin/plutil -extract "$2" raw -o - "$1" 2>/dev/null) && printf '%s' "$value"; }

home="$root/engine/home/new user"
support="$home/Library/Application Support/Stemista"
mkdir -p "$home"
if install_engine "$home" "$payload_ok" "arm64 15.3"; then pass "engine: set up, exit 0"; else fail "engine: set up" "exit $?: $(cat "$root/log")"; fi
python=$(json_field "$support/engine.json" python)
[ "$python" = "$support/engine-venv/bin/python" ] && [ -x "$python" ] &&
  pass "engine: engine.json names the environment's Python" || fail "engine: engine.json" "$(cat "$support/engine.json" 2>&1)"
[ "$(json_field "$support/engine.json" port)" = 9882 ] && pass "engine: engine.json says port 9882" || fail "engine: port" "$(cat "$support/engine.json")"
grep -qx "ARGS sync --project $payload_ok --frozen --no-dev --python 3.12" "$payload_ok/uv.calls" &&
  pass "engine: uv sync of the payload's lock, frozen, no dev tools, Python 3.12" || fail "engine: uv arguments" "$(grep ARGS "$payload_ok/uv.calls")"
for want in "UV_PROJECT_ENVIRONMENT=$support/engine-venv" "UV_PYTHON_INSTALL_DIR=$support/python" \
  "UV_CACHE_DIR=$home/Library/Caches/Stemista/uv" "UV_PYTHON_PREFERENCE=only-managed" "UV_NO_CONFIG=1" "HOME=$home"; do
  grep -qxF "ENV $want" "$payload_ok/uv.calls" && pass "engine: uv runs with $want" || fail "engine: uv environment" "no $want"
done
! grep -q "LEAKED_FROM_INSTALLER" "$payload_ok/uv.calls" && pass "engine: uv gets a clean environment" || fail "engine: clean environment" "Installer's variables reached uv"
grep -q "set up: $support/engine.json" "$home/Library/Logs/Stemista/install.log" &&
  pass "engine: logs in the user's Library" || fail "engine: log" "$(cat "$home/Library/Logs/Stemista/install.log" 2>&1)"

# Offline: the install goes on, and engine.json says why, for the plugin to show.
home="$root/engine/home/offline"
support="$home/Library/Application Support/Stemista"
mkdir -p "$home"
if install_engine "$home" "$payload_offline" "arm64 15.3"; then fail "offline" "exit 0"; else pass "offline: exit 1, nothing else fails"; fi
error=$(json_field "$support/engine.json" error)
case "$error" in
  *"could not download"*"internet"*"installer again"*) pass "offline: engine.json says to run the installer again online" ;;
  *) fail "offline: engine.json" "$(cat "$support/engine.json" 2>&1)" ;;
esac
[ -z "$(json_field "$support/engine.json" python)" ] && pass "offline: engine.json names no Python" || fail "offline" "a python in $(cat "$support/engine.json")"
grep -q "dns error" "$home/Library/Logs/Stemista/install.log" && pass "offline: uv's words in install.log" || fail "offline: log" "$(cat "$home/Library/Logs/Stemista/install.log")"

# Back online: the next install replaces the error with a working engine.json.
if install_engine "$home" "$payload_ok" "arm64 15.3"; then pass "online again: exit 0"; else fail "online again" "exit $?: $(cat "$root/log")"; fi
[ -n "$(json_field "$support/engine.json" python)" ] && [ -z "$(json_field "$support/engine.json" error)" ] &&
  pass "online again: engine.json works" || fail "online again" "$(cat "$support/engine.json")"

# Offline over a working engine (an upgrade): the engine.json that works stays.
before=$(cat "$support/engine.json")
install_engine "$home" "$payload_offline" "arm64 15.3" || true
[ "$(cat "$support/engine.json")" = "$before" ] && pass "offline upgrade: the working engine.json stays" || fail "offline upgrade" "$(cat "$support/engine.json")"

# Macs the engine's wheels do not run on: uv is never called, engine.json says why.
for machine in "x86_64 15.1" "arm64 14.6" "arm64 13.0"; do
  home="$root/engine/home/$(echo "$machine" | tr ' .' '__')"
  support="$home/Library/Application Support/Stemista"
  mkdir -p "$home"
  : >"$payload_ok/uv.calls"
  install_engine "$home" "$payload_ok" "$machine" || true
  case "$(json_field "$support/engine.json" error)" in
    *"Apple silicon and macOS 15 or later"*) pass "$machine: engine.json says the engine needs Apple silicon and macOS 15" ;;
    *) fail "$machine" "$(cat "$support/engine.json" 2>&1)" ;;
  esac
  [ ! -s "$payload_ok/uv.calls" ] && pass "$machine: uv not run" || fail "$machine: uv not run" "$(head -1 "$payload_ok/uv.calls")"
done

# No payload: nothing written.
home="$root/engine/home/nopayload"
mkdir -p "$home"
if install_engine "$home" "$root/engine/missing" "arm64 15.3"; then fail "no engine payload" "exit 0"; else pass "no engine payload: exit 1"; fi
[ ! -e "$home/Library/Application Support/Stemista/engine.json" ] && pass "no engine payload: no engine.json" || fail "no engine payload" "engine.json written"

# An engine still running from this environment stops; any other process named alike stays.
home="$root/engine/home/running"
support="$home/Library/Application Support/Stemista"
mkdir -p "$home"
install_engine "$home" "$payload_ok" "arm64 15.3"
cat >"$support/engine-venv/bin/python" <<'PY'
#!/bin/bash
sleep 30
PY
cp "$support/engine-venv/bin/python" "$root/engine/decoy-python"
"$support/engine-venv/bin/python" -m stemista_engine &
mine=$!
"$root/engine/decoy-python" -m stemista_engine &
other=$!
sleep 0.3
install_engine "$home" "$payload_ok" "arm64 15.3"
sleep 0.3
if ! kill -0 "$mine" 2>/dev/null; then pass "running engine: stopped"; else fail "running engine" "pid $mine still runs"; kill "$mine" 2>/dev/null; fi
if kill -0 "$other" 2>/dev/null; then pass "running engine: another stemista_engine untouched"; kill "$other"; else fail "running engine" "the decoy was stopped"; fi
wait 2>/dev/null

# --- STEMISTA_ENGINE_E2E=1: the real uv sets up the real engine, which answers /health ------------
if [ "${STEMISTA_ENGINE_E2E:-}" = 1 ]; then
  repo="$(cd "$scripts/../../.." && pwd)"
  real="$root/e2e/payload/engine"
  mkdir -p "$real/bin"
  (cd "$repo/engine" && tar cf - --exclude .venv --exclude e2e/out --exclude __pycache__ --exclude .pytest_cache --exclude tools/render/build .) | (cd "$real" && tar xf -)
  uv_bin="${STEMISTA_E2E_UV:-$(command -v uv)}"
  cp "$uv_bin" "$real/bin/uv"
  chmod -R a-w "$real"   # as root-owned in /Library: the setup must not write in it
  snapshot() { (cd "$1" && find . -exec stat -f '%m %z %N' {} + | LC_ALL=C sort); }
  payload_before=$(snapshot "$real")
  home="$root/e2e/home/producer"
  support="$home/Library/Application Support/Stemista"
  mkdir -p "$home"
  started=$(date +%s)
  if STEMISTA_INSTALL_UV_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/uv" install_engine "$home" "$real" "arm64 $(sw_vers -productVersion)"; then
    pass "e2e: the real engine set up in $(($(date +%s) - started)) s"
  else
    fail "e2e: set up" "$(tail -20 "$home/Library/Logs/Stemista/install.log")"
  fi
  python=$(json_field "$support/engine.json" python)
  [ -x "$python" ] && pass "e2e: engine.json names $python" || fail "e2e: engine.json" "$(cat "$support/engine.json" 2>&1)"
  ffmpeg=$(env -i HOME="$home" PATH=/usr/bin:/bin "$python" -c "from stemista_engine import audio; print(audio.bundled_ffmpeg())" 2>&1)
  [ -x "$ffmpeg" ] && pass "e2e: the engine's own ffmpeg ($(basename "$ffmpeg"))" || fail "e2e: ffmpeg" "$ffmpeg"
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  env -i HOME="$home" STEMISTA_HOME="$home" STEMISTA_PORT="$port" PATH=/usr/bin:/bin "$python" -m stemista_engine >"$root/e2e/engine.log" 2>&1 &
  engine=$!
  health=""
  for _ in $(seq 1 120); do
    health=$(curl -s "http://127.0.0.1:$port/health" || true)
    [ -n "$health" ] && break
    sleep 0.5
  done
  kill "$engine" 2>/dev/null
  wait "$engine" 2>/dev/null || true
  case "$health" in
    *'"ok":true'*) pass "e2e: the installed engine answers /health on 127.0.0.1:$port" ;;
    *) fail "e2e: /health" "${health:-no answer}: $(tail -5 "$root/e2e/engine.log")" ;;
  esac
  payload_after=$(snapshot "$real")
  [ "$payload_before" = "$payload_after" ] && pass "e2e: nothing written in the payload" ||
    fail "e2e: payload" "$(diff <(echo "$payload_before") <(echo "$payload_after") | head -5)"
fi

exit "$failed"
