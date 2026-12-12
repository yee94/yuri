#!/usr/bin/env bash
# Only unsigned toolchain files belong here. Keep modes and symlinks inside the tar.
set -euo pipefail
mode=$1 key=$2 entry=$3
root=packages/nsh/.nsh/ci-toolchain
archive="$RUNNER_TEMP/$key.tgz"

if [[ $mode == pack ]]; then
  tar -czf "$archive" -C "$root" "$entry"
  exit 0
fi

[[ $mode == restore ]]
tmp=$(mktemp -d "$RUNNER_TEMP/nsh-restore.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
api="repos/$GITHUB_REPOSITORY/actions"
# Artifact names alone do not establish provenance. In particular, never run
# binaries from a PR, a fork, or an unrelated workflow in a signing job.
gh api "$api/artifacts?name=$key&per_page=30" --jq '.artifacts[] |
  select(.expired == false and .workflow_run.head_repository_id == .workflow_run.repository_id) |
  [.id, .workflow_run.id, .digest] | @tsv' > "$tmp/candidates"
while IFS=$'\t' read -r id run digest; do
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || continue
  source=$(gh api "$api/runs/$run" --jq '[.path,.event,.head_branch] | join(":")') || continue
  case "$source" in
    .github/workflows/nsh-toolchain-cache.yml:push:main|.github/workflows/nsh-toolchain-cache.yml:push:feat/nsh-desktop|\
    .github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:main|.github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:feat/nsh-desktop|\
    .github/workflows/release.yml:push:v[0-9]*) ;;
    *) continue ;;
  esac
  gh api "$api/artifacts/$id/zip" > "$tmp/artifact.zip" || continue
  actual=$(openssl dgst -sha256 "$tmp/artifact.zip" | awk '{print $NF}')
  [[ sha256:$actual == "$digest" ]] || continue
  unzip -p "$tmp/artifact.zip" "$key.tgz" > "$tmp/tool.tgz" || continue
  tar -xzf "$tmp/tool.tgz" -C "$tmp" "$entry" || continue
  mkdir -p "$root/$(dirname "$entry")"
  mv "$tmp/$entry" "$root/$entry"
  echo "Restored $entry from $source (run $run)"
  echo 'hit=true' >> "$GITHUB_OUTPUT"
  exit 0
done < "$tmp/candidates"
echo "No reusable artifact for $entry"
