#!/bin/sh
# All tests in a real Chrome, each with an empty profile of its own. Your own browser is not touched.
#
#   cargo build -p touchdown-cli && sh extension/tests/real.sh
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
chrome=${CHROME:-}
for p in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" /usr/bin/google-chrome /usr/bin/chromium; do
  [ -n "$chrome" ] || [ ! -x "$p" ] || chrome=$p
done
[ -n "$chrome" ] || { echo "Skipped: there is no Chrome here. CHROME can name one."; exit 0; }
program=${TOUCHDOWN:-$here/target/debug/touchdown}
[ -x "$program" ] || { echo "Build Touchdown first: cargo build -p touchdown-cli" >&2; exit 1; }

# macOS keeps the Desktop closed to programs that a browser starts, and the path of a socket has to be short.
to=$(mktemp -d /tmp/tdreal-XXXXXX)
trap 'rm -rf "$to"' EXIT
cp -R "$here/extension" "$to/extension"
cp "$program" "$to/touchdown"
export CHROME="$chrome" TOUCHDOWN="$to/touchdown" TMPDIR="$to"
cd "$to/extension/tests/chrome"
bad=0
node --test --test-concurrency=1 ./*.test.mjs || bad=1
node ordinary.mjs || bad=1
node hostile.mjs || bad=1
exit $bad
