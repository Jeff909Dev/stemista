#!/bin/sh
# Usage: remove-previous.sh <target volume> <path from the volume root> [<home>]
#
# Installer overlays a payload on whatever sits at the destination, so files left from an older
# bundle (or an older engine) would stay inside the new one and break its code-signature seal
# (Stepista audit D5-9). This removes <volume>/<path> and, given a home, a copy at <home>/<path>
# that a developer put in their own Library, so a DAW never lists Stemista twice.
# Every removal is logged; Installer writes the output to /var/log/install.log.
set -eu

volume="${1%/}"
path="$2"
home="${3:-}"

remove() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    echo "Stemista: removing $1"
    rm -rf "$1"
  fi
}

remove "$volume/$path"
if [ -n "$home" ] && [ -d "$home" ]; then
  remove "${home%/}/$path"
fi
exit 0
