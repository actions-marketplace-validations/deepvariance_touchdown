#!/bin/sh
# Try the browser extension from this folder, before it is in the store.
#
#   sh extension/try.sh         builds Touchdown and puts it with the extension into ~/Touchdown-trial
#   sh extension/try.sh undo    takes all of it away again
#
# An installed Touchdown stays as it is. The folder is not on the Desktop, because macOS keeps the Desktop,
# Documents and Downloads closed to programs that a browser starts.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
to="$HOME/Touchdown-trial"

if [ "${1:-}" = undo ]; then
  if [ ! -f "$to/.made-by-touchdown" ]; then
    echo "There is no trial in $to."
    exit 0
  fi
  "$to/touchdown" chrome remove
  rm -rf "$to/extension"
  rm -f "$to/touchdown" "$to/.made-by-touchdown"
  rmdir "$to" 2>/dev/null || echo "$to holds other files, so the folder stays."
  echo "Last step: open chrome://extensions and remove Touchdown there."
  exit 0
fi
[ -z "${1:-}" ] || { echo "Use it without a word, or with: undo" >&2; exit 1; }

if [ -e "$to" ] && [ ! -f "$to/.made-by-touchdown" ]; then
  echo "$to is there already and not from this script. Nothing was changed." >&2
  exit 1
fi
program=${TOUCHDOWN_BUILD:-}
if [ -z "$program" ]; then
  (cd "$here" && cargo build --release -p touchdown-cli)
  program="$here/target/release/touchdown"
fi
mkdir -p "$to"
touch "$to/.made-by-touchdown"
rm -rf "$to/extension"
cp -R "$here/extension/chrome" "$to/extension"
cp "$program" "$to/touchdown.new"
mv "$to/touchdown.new" "$to/touchdown"
"$to/touchdown" chrome
cat <<TEXT

Only for this trial, instead of the store:
  1. Open chrome://extensions and turn on "Developer mode" at the top right.
  2. Click "Load unpacked" and choose $to/extension
     After a new build: click the round arrow on Touchdown's card there.
  3. Click the puzzle piece next to the address bar, then Touchdown.

Take all of it away again: sh $here/extension/try.sh undo
TEXT
