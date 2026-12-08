#!/usr/bin/env bash
set -euo pipefail

# Yuri Native Relay standalone installer for Linux and macOS.
# Downloads static release binaries from GitHub Releases (relay-native/v*)
# and strictly verifies SHA256SUMS.txt before installation.

REPO="${YURI_RELAY_REPO:-yee94/yuri}"
INSTALL_DIR="${YURI_RELAY_INSTALL_DIR:-/usr/local/bin}"
VERSION="${YURI_RELAY_VERSION:-}"
INCLUDE_PRERELEASE="false"
BIN_SELECTION="all"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version <X.Y.Z>      Install a specific version (without leading v or relay-native/v)
  --prerelease           Allow resolving the latest prerelease relay-native/v* tag
  --install-dir <dir>    Target directory for binaries (default: /usr/local/bin)
  --repo <owner/repo>    GitHub repository (default: yee94/yuri)
  --bin <all|relay|push> Which binaries to install (default: all)
  -h, --help             Show this help message

Environment overrides:
  YURI_RELAY_REPO, YURI_RELAY_INSTALL_DIR, YURI_RELAY_VERSION, GITHUB_TOKEN
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --prerelease)
      INCLUDE_PRERELEASE="true"
      shift
      ;;
    --install-dir)
      INSTALL_DIR="${2:?--install-dir requires a value}"
      shift 2
      ;;
    --repo)
      REPO="${2:?--repo requires a value}"
      shift 2
      ;;
    --bin)
      BIN_SELECTION="${2:?--bin requires a value}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$BIN_SELECTION" in
  all|relay|push) ;;
  *)
    echo "Invalid --bin value '$BIN_SELECTION' (expected: all, relay, or push)." >&2
    exit 1
    ;;
esac

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Required command not found: $1" >&2
    exit 1
  fi
}

require_cmd curl
require_cmd tar
require_cmd install

detect_target() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Linux)
      case "$arch" in
        x86_64|amd64) echo "linux-x86_64-musl" ;;
        aarch64|arm64) echo "linux-aarch64-musl" ;;
        *)
          echo "Unsupported Linux architecture: $arch" >&2
          exit 1
          ;;
      esac
      ;;
    Darwin)
      case "$arch" in
        arm64|aarch64) echo "darwin-arm64" ;;
        x86_64|amd64) echo "darwin-x86_64" ;;
        *)
          echo "Unsupported macOS architecture: $arch" >&2
          exit 1
          ;;
      esac
      ;;
    *)
      echo "Unsupported OS: $os (use the Windows zip release on Windows)." >&2
      exit 1
      ;;
  esac
}

curl_fetch() {
  local url="$1"
  local output="$2"
  local -a args=(
    --fail
    --silent
    --show-error
    --location
    --retry 3
    --retry-delay 2
    -H "Accept: application/vnd.github+json"
    -H "User-Agent: yuri-relay-native-installer"
  )
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    args+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  curl "${args[@]}" --output "$output" "$url"
}

resolve_latest_version() {
  local api_url="https://api.github.com/repos/${REPO}/releases?per_page=100"
  local json_file="$1"
  curl_fetch "$api_url" "$json_file"

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$json_file" "$INCLUDE_PRERELEASE" <<'PY'
import json, sys
path, allow_pre = sys.argv[1], sys.argv[2] == "true"
releases = json.load(open(path, "r", encoding="utf-8"))
for rel in releases:
    if rel.get("draft"):
        continue
    tag = rel.get("tag_name") or ""
    if not tag.startswith("relay-native/v"):
        continue
    if not allow_pre and rel.get("prerelease"):
        continue
    print(tag[len("relay-native/v"):])
    sys.exit(0)
sys.exit(1)
PY
    return
  fi

  if command -v node >/dev/null 2>&1; then
    node - "$json_file" "$INCLUDE_PRERELEASE" <<'NODE'
const fs = require('fs');
const [jsonPath, allowPre] = process.argv.slice(2);
const releases = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
for (const rel of releases) {
  if (rel.draft) continue;
  const tag = rel.tag_name || '';
  if (!tag.startsWith('relay-native/v')) continue;
  if (allowPre !== 'true' && rel.prerelease) continue;
  process.stdout.write(tag.slice('relay-native/v'.length) + '\n');
  process.exit(0);
}
process.exit(1);
NODE
    return
  fi

  echo "Unable to resolve latest release without python3 or node; pass --version <X.Y.Z> explicitly." >&2
  exit 1
}

verify_sha256() {
  local sums_file="$1"
  local archive_name="$2"
  local archive_path="$3"

  local expected actual
  expected="$(awk -v name="$archive_name" '$2 == name || $2 == ("*" name) { print $1; exit }' "$sums_file")"
  if [[ -z "$expected" ]]; then
    echo "Checksum entry for ${archive_name} not found in SHA256SUMS.txt." >&2
    exit 1
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive_path" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive_path" | awk '{ print $1 }')"
  else
    echo "Neither sha256sum nor shasum is available for checksum verification." >&2
    exit 1
  fi

  if [[ "$actual" != "$expected" ]]; then
    echo "SHA-256 verification failed for ${archive_name}!" >&2
    echo "  expected: ${expected}" >&2
    echo "  actual:   ${actual}" >&2
    exit 1
  fi
}

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

TARGET="$(detect_target)"

if [[ -n "$VERSION" ]]; then
  VERSION="${VERSION#relay-native/}"
  VERSION="${VERSION#v}"
else
  echo "Resolving latest relay-native release from ${REPO}..."
  if ! VERSION="$(resolve_latest_version "${TMP_DIR}/releases.json")" || [[ -z "$VERSION" ]]; then
    echo "Could not find a matching relay-native/v* release in ${REPO}. Pass --version <X.Y.Z> or --prerelease." >&2
    exit 1
  fi
fi

TAG="relay-native/v${VERSION}"
ARCHIVE_NAME="yuri-relay-native-v${VERSION}-${TARGET}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

echo "Downloading ${ARCHIVE_NAME} (${TAG})..."
curl_fetch "${BASE_URL}/${ARCHIVE_NAME}" "${TMP_DIR}/${ARCHIVE_NAME}"
curl_fetch "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"

echo "Verifying SHA-256 checksum..."
verify_sha256 "${TMP_DIR}/SHA256SUMS.txt" "$ARCHIVE_NAME" "${TMP_DIR}/${ARCHIVE_NAME}"

mkdir -p "${TMP_DIR}/extract"
tar -xzf "${TMP_DIR}/${ARCHIVE_NAME}" -C "${TMP_DIR}/extract"

if [[ ! -d "$INSTALL_DIR" ]]; then
  mkdir -p "$INSTALL_DIR"
fi

if [[ ! -w "$INSTALL_DIR" ]]; then
  echo "Install directory '${INSTALL_DIR}' is not writable. Re-run with sudo or pass --install-dir \"\$HOME/.local/bin\"." >&2
  exit 1
fi

install_bin() {
  local name="$1"
  local src
  src="$(find "${TMP_DIR}/extract" -type f -name "$name" | head -n 1)"
  if [[ -z "$src" ]]; then
    echo "Binary '${name}' not found inside ${ARCHIVE_NAME}." >&2
    exit 1
  fi
  install -m 0755 "$src" "${INSTALL_DIR}/${name}"
  echo "Installed ${INSTALL_DIR}/${name}"
}

if [[ "$BIN_SELECTION" == "all" || "$BIN_SELECTION" == "relay" ]]; then
  install_bin "yuri-relay"
fi
if [[ "$BIN_SELECTION" == "all" || "$BIN_SELECTION" == "push" ]]; then
  install_bin "yuri-push-relay"
fi

if [[ "$BIN_SELECTION" == "all" || "$BIN_SELECTION" == "relay" ]]; then
  "${INSTALL_DIR}/yuri-relay" --version || true
elif [[ "$BIN_SELECTION" == "push" ]]; then
  "${INSTALL_DIR}/yuri-push-relay" --version || true
fi
