#!/usr/bin/env bash
set -euo pipefail

# Sign, package (.zip + .dmg), notarize, staple, and generate full-mac.yml for Yuri Native macOS.
# Usage: package-macos-release.sh <app-bundle-path> <version> <out-dir>

APP_BUNDLE="${1:?app bundle path required}"
VERSION="${2:?version required}"
OUT_DIR="${3:?output directory required}"
ARCH="${4:-arm64}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ENTITLEMENTS="${YURI_MAC_ENTITLEMENTS:-$SCRIPT_DIR/macos-entitlements.plist}"

if [[ ! -d "$APP_BUNDLE" ]]; then
  echo "App bundle not found: $APP_BUNDLE" >&2
  exit 1
fi
if [[ ! -f "$ENTITLEMENTS" ]]; then
  echo "Entitlements plist not found: $ENTITLEMENTS" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

KEYCHAIN_ARGS=()
if [[ -n "${RUNNER_TEMP:-}" && -f "$RUNNER_TEMP/developer-id.keychain-db" ]]; then
  KEYCHAIN_ARGS=(--keychain "$RUNNER_TEMP/developer-id.keychain-db")
fi

SIGN_IDENTITY="${YURI_MAC_SIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]]; then
  if [[ ${#KEYCHAIN_ARGS[@]} -gt 0 ]]; then
    SIGN_IDENTITY="$(security find-identity -v -p codesigning "$RUNNER_TEMP/developer-id.keychain-db" | awk -F'"' '/Developer ID Application:/ { print $2; exit }')"
  else
    SIGN_IDENTITY="$(security find-identity -v -p codesigning | awk -F'"' '/Developer ID Application:/ { print $2; exit }')"
  fi
fi
if [[ -z "$SIGN_IDENTITY" ]]; then
  echo "Developer ID Application signing identity not found in keychain." >&2
  security find-identity -v -p codesigning >&2 || true
  exit 1
fi

echo "Signing nested Mach-O binaries inside $APP_BUNDLE with: $SIGN_IDENTITY"
# Strip quarantine / Finder xattrs that break codesign seal
xattr -cr "$APP_BUNDLE"

# Sign all nested Mach-O executables and dynamic libraries inside-out (deepest path first)
while IFS= read -r bin; do
  [[ -z "$bin" ]] && continue
  # Skip the main bundle executable; it is signed with the bundle itself at the end.
  if [[ "$bin" == "$APP_BUNDLE/Contents/MacOS/"* ]]; then
    continue
  fi
  if file -b "$bin" | grep -q "Mach-O"; then
    echo "  codesign nested: ${bin#"$APP_BUNDLE/"}"
    codesign --force --options runtime --timestamp ${KEYCHAIN_ARGS[@]+"${KEYCHAIN_ARGS[@]}"} \
      --entitlements "$ENTITLEMENTS" \
      --sign "$SIGN_IDENTITY" \
      "$bin"
  fi
done < <(find "$APP_BUNDLE/Contents" -type f ! -type l | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-)

echo "Signing app bundle: $APP_BUNDLE"
codesign --force --options runtime --timestamp ${KEYCHAIN_ARGS[@]+"${KEYCHAIN_ARGS[@]}"} \
  --entitlements "$ENTITLEMENTS" \
  --sign "$SIGN_IDENTITY" \
  "$APP_BUNDLE"

codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"

ZIP_PATH="$OUT_DIR/Yuri-${VERSION}-mac-${ARCH}.zip"
DMG_PATH="$OUT_DIR/Yuri-${VERSION}-mac-${ARCH}.dmg"
rm -f "$ZIP_PATH" "$DMG_PATH"

echo "Creating temporary ZIP for notarization..."
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_PATH"

if [[ "${YURI_SKIP_NOTARIZE:-0}" != "1" ]]; then
  : "${APPLE_API_KEY:?APPLE_API_KEY path is required for notarization}"
  : "${APPLE_API_KEY_ID:?APPLE_API_KEY_ID is required for notarization}"
  : "${APPLE_API_ISSUER:?APPLE_API_ISSUER is required for notarization}"

  echo "Notarizing app ZIP..."
  xcrun notarytool submit "$ZIP_PATH" \
    --key "$APPLE_API_KEY" \
    --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" \
    --wait

  echo "Stapling notarization ticket to app bundle..."
  xcrun stapler staple "$APP_BUNDLE"
  xcrun stapler validate "$APP_BUNDLE"

  # Recreate final ZIP with stapled ticket inside Yuri.app
  rm -f "$ZIP_PATH"
  ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_PATH"
fi

COPYFILE_DISABLE=1 tar -czf "$OUT_DIR/Yuri-${VERSION}-mac-${ARCH}.tar.gz" \
  -C "$(dirname "$APP_BUNDLE")" "$(basename "$APP_BUNDLE")"

echo "Creating DMG installer: $DMG_PATH"
DMG_STAGE="$(mktemp -d "${RUNNER_TEMP:-/tmp}/yuri-dmg-stage.XXXXXX")"
DMG_WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/yuri-dmg-work.XXXXXX")"
trap 'rm -rf "$DMG_STAGE" "$DMG_WORK"' EXIT
ditto "$APP_BUNDLE" "$DMG_STAGE/$(basename "$APP_BUNDLE")"
ln -s /Applications "$DMG_STAGE/Applications"

# Compressing directly from -srcfolder leaves unreferenced data in the image, so convert in a second pass.
hdiutil create \
  -volname "Yuri" \
  -srcfolder "$DMG_STAGE" \
  -ov \
  -format UDRO \
  "$DMG_WORK/raw.dmg"
hdiutil convert "$DMG_WORK/raw.dmg" -format ULMO -o "$DMG_PATH"

codesign --force --timestamp ${KEYCHAIN_ARGS[@]+"${KEYCHAIN_ARGS[@]}"} --sign "$SIGN_IDENTITY" "$DMG_PATH"

if [[ "${YURI_SKIP_NOTARIZE:-0}" != "1" ]]; then
  echo "Notarizing DMG..."
  xcrun notarytool submit "$DMG_PATH" \
    --key "$APPLE_API_KEY" \
    --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" \
    --wait
  xcrun stapler staple "$DMG_PATH"
  xcrun stapler validate "$DMG_PATH"
fi

node "$SCRIPT_DIR/write-installer-feed.mjs" "$OUT_DIR" "$VERSION" darwin "$ARCH"

ls -lh "$ZIP_PATH" "$DMG_PATH" "$OUT_DIR/full-mac.yml"
