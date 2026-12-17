#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

javac --release 17 -sourcepath packages/nsh/android/src -d "$OUT" \
  packages/nsh/android/tests/realtime-io/RelayStreamCancellationTest.java \
  packages/nsh/android/tests/realtime-io/RelayTunnelResumeTest.java

mkfifo "$OUT/relay-output"
bun packages/nsh/tests/relay/fixture.mjs "$OUT/gateway" > "$OUT/relay-output" &
fixture_pid=$!
trap 'kill "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; rm -rf "$OUT"' EXIT
read -r -t 5 startup < "$OUT/relay-output"
config_url=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).configURL)' "$startup")
java -cp "$OUT" com.yee94.yuri.nsh.RelayStreamCancellationTest "$config_url"
java -cp "$OUT" com.yee94.yuri.nsh.RelayTunnelResumeTest "$config_url"
