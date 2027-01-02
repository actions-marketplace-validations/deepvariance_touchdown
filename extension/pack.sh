#!/bin/sh
# Makes the package for the store: the files of the extension as they are, without "key" in the manifest,
# which only gives a copy from this folder the same id as the one in the store.
#
#   sh extension/pack.sh [touchdown-chrome.zip]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-touchdown-chrome.zip}
case $out in /*) ;; *) out=$PWD/$out ;; esac
to=$(mktemp -d)
trap 'rm -rf "$to"' EXIT
cp -R "$here/chrome/." "$to"
rm -rf "$to/protocol" "$to/protocol.md"
find "$to" -name '.*' -type f -exec rm {} +
grep -v '^  "key": ' "$here/chrome/manifest.json" > "$to/manifest.json"
rm -f "$out"
cd "$to"
zip -q -X -r "$out" .
unzip -l "$out"
