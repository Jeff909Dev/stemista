#!/bin/bash
# npm run bridge:install
#
# Copies plugin/bridge/StemistaBridge into <User Library>/Remote Scripts/ of every User Library that
# a Live's Library.cfg names ($HOME/Library/Preferences/Ableton/Live */Library.cfg), or into the
# default $HOME/Music/Ableton/User Library when no Live names one, then prints the one step left in
# Live. Ableton's KB puts user Remote Scripts there since Live 10.1.13, and that folder survives
# Live upgrades. Rerunning converges. Live reads Remote Scripts only at startup and keeps the Control
# Surface choice in its binary Preferences.cfg, so nothing here touches a running Live or its
# preferences: it only reads Library.cfg and Log.txt. $HOME is the home it installs for (the tests
# give it fake ones). Runs on macOS's /bin/bash 3.2.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
bridge="$here/StemistaBridge"
name=StemistaBridge
home="${HOME%/}"

# stderr, because libraries() prints its result on stdout.
log() { echo "$name: $*" >&2; }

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

# Called in an `if`, where bash ignores set -e, so each step checks its own status.
install_into() {
  local scripts="$1/Remote Scripts"
  local new="$scripts/.$name.new.$$" old="$scripts/.$name.old.$$"
  mkdir -p "$scripts" || return 1
  # Leftovers of a run that stopped halfway.
  rm -rf "$scripts/.$name.new."* "$scripts/.$name.old."* || return 1
  cp -R "$bridge" "$new" || return 1
  # Bytecode a test run left beside the source: Live compiles its own.
  find "$new" -name __pycache__ -type d -prune -exec rm -rf {} + || return 1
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

# The Control Surface slots as the newest Live printed them at its last start.
live_log=$(ls -t "$home"/Library/Preferences/Ableton/Live\ */Log.txt 2>/dev/null | head -1 || true)
slots=""
chosen=""
if [ -n "$live_log" ]; then
  block=$(grep -ao 'MidiRemoteScript [0-9]* \[Control Surface="[^"]*"' "$live_log" | tail -7 || true)
  if printf '%s\n' "$block" | grep -q "Control Surface=\"$name\""; then chosen=1; fi
  slots=$(printf '%s\n' "$block" | grep 'Control Surface="None"' | awk '{print $2}' | paste -sd, - | sed 's/,/, /g' || true)
fi

echo
if [ -n "$chosen" ]; then
  echo "$name is already a Control Surface in Live. Restart Live to load this copy."
else
  echo "One step left, in Live:"
  echo "  1. Save your set and restart Live, which reads Remote Scripts only at startup."
  echo "  2. Open Settings > Link, Tempo & MIDI."
  if [ -n "$slots" ]; then
    echo "  3. In a free Control Surface slot (free at Live's last start: $slots), choose $name."
  else
    echo "  3. In a free Control Surface slot, choose $name."
  fi
  echo "     Leave its Input and Output on None."
fi
echo "Stemista's engine then finds it on 127.0.0.1:9881."
