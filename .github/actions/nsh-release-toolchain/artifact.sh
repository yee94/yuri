#!/usr/bin/env bash
# Only unsigned build inputs belong here. Keep modes and symlinks inside the tar.
set -euo pipefail
mode=$1 key=$2 entry=$3
if [[ ${RUNNER_OS:-} == Windows ]]; then RUNNER_TEMP=$(cygpath -u "$RUNNER_TEMP"); fi
root=${4:-packages/nsh/.nsh/ci-toolchain}
suffix=tgz
if [[ $key == yuri-build-* ]]; then suffix=tar.zst; fi
archive="$RUNNER_TEMP/$key.$suffix"

cache_tar() {
  if [[ $entry == bun-cache ]]; then
    # Bun's package/version aliases point at the original runner. Keep the
    # package@version directories and let Bun recreate the local aliases.
    tar --exclude='bun-cache/[!@]*/*@@@*' --exclude='bun-cache/@*/*/*@@@*' "$@"
  else
    tar "$@"
  fi
}

if [[ $mode == pack ]]; then
  if [[ $suffix == tar.zst ]]; then
    if [[ $entry == release ]]; then
      # Only dependency outputs. Cargo must rebuild the application on a source change.
      tar -cf - --exclude='*yuri_nsh_desktop*' --exclude='*yuri-nsh-desktop*' --exclude='release/incremental' -C "$root" "$entry"
    else
      cache_tar -cf - -C "$root" "$entry"
    fi | zstd -q -T2 -1 -o "$archive" -f
  else
    tar -czf "$archive" -C "$root" "$entry"
  fi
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
if [[ $mode == restore && $suffix == tgz && ! -s $tmp/candidates ]]; then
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
    .github/workflows/release.yml:push:nsh-beta/v[0-9]*-beta.[0-9]*|.github/workflows/release.yml:push:nsh-stable/v[0-9]*)
      [[ $key == yuri-build-v1-ota-deps-* ]] || continue ;;
    .github/workflows/release-build-cache.yml:push:main|.github/workflows/release-build-cache.yml:push:feat/nsh-desktop|\
    .github/workflows/release-build-cache.yml:workflow_dispatch:main|.github/workflows/release-build-cache.yml:workflow_dispatch:feat/nsh-desktop)
      [[ $key == yuri-build-* ]] || continue ;;
    .github/workflows/nsh-toolchain-cache.yml:push:main|.github/workflows/nsh-toolchain-cache.yml:push:feat/nsh-desktop|\
    .github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:main|.github/workflows/nsh-toolchain-cache.yml:workflow_dispatch:feat/nsh-desktop|\
    .github/workflows/release.yml:push:v[0-9]*) ;;
    *) continue ;;
  esac
  refresh=false
  if [[ $name != "$key" ]] || node -e 'process.exit(Date.parse(process.argv[1]) > Date.now() + (process.argv[2] === "tgz" ? 14 : 5) * 86400000 ? 1 : 0)' "$expires" "$suffix"; then
    refresh=true
  fi
  if [[ $mode == find ]]; then
    echo "refresh=$refresh" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  # A warm job has no consumer. Download only when renewing an expiring archive.
  if [[ $suffix == tar.zst && ${YURI_WARM_BUILD:-} == 1 && $refresh == false ]]; then
    echo "Already warm: $name"
    echo 'hit=true' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  gh api "$api/artifacts/$id/zip" > "$tmp/artifact.zip" || continue
  actual=$(openssl dgst -sha256 "$tmp/artifact.zip" | awk '{print $NF}')
  [[ sha256:$actual == "$digest" ]] || continue
  # Both macOS and Windows ship bsdtar. Git Bash may lack unzip and shadow bsdtar with GNU tar.
  reader=tar
  if [[ ${RUNNER_OS:-} == Windows ]]; then reader=/c/Windows/System32/tar.exe; fi
  if [[ $("$reader" --version) == *bsdtar* ]]; then
    (cd "$tmp" && "$reader" -xOf artifact.zip "$name.$suffix") > "$tmp/tool.$suffix" || continue
  else
    unzip -p "$tmp/artifact.zip" "$name.$suffix" > "$tmp/tool.$suffix" || continue
  fi
  if [[ $suffix == tar.zst ]]; then
    [[ ! -e "$root/$entry" ]] || exit 1
    mkdir "$tmp/$id"
    zstd -dc "$tmp/tool.$suffix" | cache_tar -xf - -C "$tmp/$id" "$entry" || continue
    mv "$tmp/$id/$entry" "$tmp/$entry"
  else
    tar -xzf "$tmp/tool.tgz" -C "$tmp" "$entry" || continue
  fi
  mkdir -p "$root/$(dirname "$entry")"
  mv "$tmp/$entry" "$root/$entry"
  echo "Restored $entry from $source (run $run)"
  echo "refresh=$refresh" >> "$GITHUB_OUTPUT"
  echo 'hit=true' >> "$GITHUB_OUTPUT"
  exit 0
done < "$tmp/candidates"
echo "No reusable artifact for $entry"
