#!/usr/bin/env bash
# Only unsigned toolchain files belong here. Keep modes and symlinks inside the tar.
set -euo pipefail
mode=$1 key=$2 entry=$3
if [[ ${RUNNER_OS:-} == Windows ]]; then RUNNER_TEMP=$(cygpath -u "$RUNNER_TEMP"); fi
root=packages/nsh/.nsh/ci-toolchain
archive="$RUNNER_TEMP/$key.tgz"

if [[ $mode == pack ]]; then
  tar -czf "$archive" -C "$root" "$entry"
  exit 0
fi

[[ $mode == restore || $mode == find ]]
tmp=$(mktemp -d "$RUNNER_TEMP/nsh-restore.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
api="repos/$GITHUB_REPOSITORY/actions"
# Artifact names alone do not establish provenance. In particular, never run
# binaries from a PR, a fork, or an unrelated workflow in a signing job.
list_artifacts() {
  gh api "$api/artifacts?$1" --jq '.artifacts[] |
  select(.expired == false and .workflow_run.head_repository_id == .workflow_run.repository_id) |
  [.id, .workflow_run.id, .digest, .name, .expires_at] | @tsv' | tr -d '\r'
}
list_artifacts "name=$key&per_page=30" > "$tmp/candidates"
# Import the previous runner-specific archives once, keeping the full revision or recipe.
legacy='^$'
if [[ $mode == restore && ! -s $tmp/candidates ]]; then
  case "$key" in
    nsh-cli-v2-macos-*) legacy="^nsh-cli-v1-${key#nsh-cli-v2-macos-}-[0-9a-f]{64}$" ;;
    nsh-cli-v2-win-*) legacy="^nsh-cli-v1-${key#nsh-cli-v2-}-[0-9a-f]{64}$" ;;
    nsh-sdk-v2-*) legacy="^nsh-sdk-v1-${key#nsh-sdk-v2-}-[0-9a-f]{64}-[0-9a-f]{64}$" ;;
  esac
  list_artifacts 'per_page=100' > "$tmp/candidates"
fi
while IFS=$'\t' read -r id run digest name expires; do
  [[ $name == "$key" || $name =~ $legacy ]] || continue
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || continue
  source=$(gh api "$api/runs/$run" --jq '[.path,.event,.head_branch] | join(":")') || continue
  case "$source" in
    .github/workflows/nsh-toolchain-cache.yml:push:main|.github/workflows/nsh-toolchain-cache.yml:push:feat/nsh-desktop|\
    .github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:main|.github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:feat/nsh-desktop|\
    .github/workflows/release.yml:push:v[0-9]*) ;;
    *) continue ;;
  esac
  refresh=false
  if [[ $name != "$key" ]] || node -e 'process.exit(Date.parse(process.argv[1]) > Date.now() + 14 * 86400000 ? 1 : 0)' "$expires"; then
    refresh=true
  fi
  if [[ $mode == find ]]; then
    echo "refresh=$refresh" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  gh api "$api/artifacts/$id/zip" > "$tmp/artifact.zip" || continue
  actual=$(openssl dgst -sha256 "$tmp/artifact.zip" | awk '{print $NF}')
  [[ sha256:$actual == "$digest" ]] || continue
  # Both macOS and Windows ship bsdtar. Git Bash may lack unzip and shadow bsdtar with GNU tar.
  reader=tar
  if [[ ${RUNNER_OS:-} == Windows ]]; then reader=/c/Windows/System32/tar.exe; fi
  if [[ $("$reader" --version) == *bsdtar* ]]; then
    (cd "$tmp" && "$reader" -xOf artifact.zip "$name.tgz") > "$tmp/tool.tgz" || continue
  else
    unzip -p "$tmp/artifact.zip" "$name.tgz" > "$tmp/tool.tgz" || continue
  fi
  tar -xzf "$tmp/tool.tgz" -C "$tmp" "$entry" || continue
  mkdir -p "$root/$(dirname "$entry")"
  mv "$tmp/$entry" "$root/$entry"
  echo "Restored $entry from $source (run $run)"
  echo "refresh=$refresh" >> "$GITHUB_OUTPUT"
  echo 'hit=true' >> "$GITHUB_OUTPUT"
  exit 0
done < "$tmp/candidates"
echo "No reusable artifact for $entry"
