#!/bin/sh
set -eu
entry="$0"
while [ -L "$entry" ]; do
  directory="$(CDPATH= cd -P -- "$(dirname -- "$entry")" && pwd)"
  target="$(readlink -- "$entry")"
  case "$target" in /*) entry="$target" ;; *) entry="$directory/$target" ;; esac
done
root="$(CDPATH= cd -P -- "$(dirname -- "$entry")" && pwd)"
# Only OpenCode is added to the child PATH; the private Bun runtime never shadows system binaries.
export PATH="$root/bin:${PATH:-/usr/bin:/bin}"
exec "$root/runtime/bun" "$root/lib/bin/cli.js" "$@"
