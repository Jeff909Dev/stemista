#!/bin/bash
# Usage: install-bridge.sh <home> <user> [<bridge folder>]
#
# Copies StemistaBridge into <User Library>/Remote Scripts/ for every Ableton Live that <user> has
# opened. Ableton's KB puts user Remote Scripts there since Live 10.1.13, and that folder survives
# Live upgrades. Each Live names its User Library in
# <home>/Library/Preferences/Ableton/Live */Library.cfg. With no Library.cfg (Live never opened),
# the default <home>/Music/Ableton/User Library is used.
#
# Rerunning converges to the same tree. As root, everything it creates is handed to <user>.
# Runs on macOS's /bin/bash 3.2.
set -euo pipefail

home="${1%/}"
user="$2"
bridge="${3:-/Library/Application Support/Stemista/StemistaBridge}"
name=StemistaBridge

# stderr, because libraries() prints its result on stdout. Installer logs both.
log() { echo "Stemista bridge: $*" >&2; }

if [ ! -f "$bridge/__init__.py" ]; then
  log "no bridge at $bridge"
  exit 1
fi

# The value of UserLibrary/LibraryProject/<field>@Value in a Library.cfg, or nothing.
cfg_value() {
  /usr/bin/xmllint --xpath "string(//UserLibrary/LibraryProject/$2/@Value)" "$1" 2>/dev/null || true
}

# Prints each User Library once, one per line.
libraries() {
  local cfg path project found=""
  for cfg in "$home"/Library/Preferences/Ableton/Live\ */Library.cfg; do
    [ -f "$cfg" ] || continue
    path=$(cfg_value "$cfg" ProjectPath)
    project=$(cfg_value "$cfg" ProjectName)
    if [ -z "$path" ] || [ -z "$project" ]; then
      log "no User Library in $cfg"
    elif [ ! -d "$path" ]; then
      # An unmounted drive: creating it here would leave a stray folder in /Volumes.
      log "skipping ${path%/}/$project from $cfg: $path does not exist"
    else
      echo "${path%/}/$project"
      found=1
    fi
  done
  [ -n "$found" ] || echo "$home/Music/Ableton/User Library"
}

own() {
  if [ "$(id -u)" = 0 ]; then chown -R "$user:staff" "$1"; fi
}

# mkdir -p that gives every level it creates to the user, so Live can write there later.
make_dir() {
  local dir="$1" top=""
  while [ ! -d "$dir" ]; do
    top="$dir"
    dir=$(dirname "$dir")
  done
  [ -n "$top" ] || return 0
  mkdir -p "$1" && own "$top"
}

# Called in an `if`, where bash ignores set -e, so each step checks its own status.
install_into() {
  local scripts="$1/Remote Scripts"
  local new="$scripts/.$name.new.$$" old="$scripts/.$name.old.$$"
  make_dir "$scripts" || return 1
  # Leftovers of a run that stopped halfway.
  rm -rf "$scripts/.$name.new."* "$scripts/.$name.old."* || return 1
  cp -R "$bridge" "$new" || return 1
  # Bytecode beside the source: Live compiles its own.
  find "$new" -name __pycache__ -type d -prune -exec rm -rf {} + || return 1
  own "$new" || return 1
  # rename(2) cannot replace a folder, so the old copy steps aside first. Live only reads Remote
  # Scripts at startup, and a crash between the two renames leaves a state the next run repairs.
  if [ -e "$scripts/$name" ] || [ -L "$scripts/$name" ]; then
    mv "$scripts/$name" "$old" || return 1
  fi
  mv "$new" "$scripts/$name" || return 1
  rm -rf "$old"
}

installed=0
while IFS= read -r library; do
  if install_into "$library"; then
    log "installed in $library/Remote Scripts/$name"
    installed=$((installed + 1))
  else
    log "could not install in $library/Remote Scripts"
  fi
done < <(libraries | awk '!seen[$0]++')

if [ "$installed" = 0 ]; then
  log "no User Library got the bridge"
  exit 1
fi
