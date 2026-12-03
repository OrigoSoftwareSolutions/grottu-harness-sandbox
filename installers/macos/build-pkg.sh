#!/bin/sh
# Builds the macOS installer (.pkg) from a payload made by installers/build-payload.mjs.
# Runs on macOS only (pkgbuild, productbuild).
#
#   sh installers/macos/build-pkg.sh <payload dir> <output dir>
#
# Optional signing and notarization (all three notary values are needed to notarize):
#   DEVELOPER_ID_INSTALLER   "Developer ID Installer: Origo hf. (TEAMID)", in the build keychain
#   NOTARY_APPLE_ID, NOTARY_TEAM_ID, NOTARY_PASSWORD (app-specific password)
set -eu
PAYLOAD="$(cd "$1" && pwd)"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(/usr/bin/plutil -extract version raw -o - "$PAYLOAD/manifest.json" 2>/dev/null || python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$PAYLOAD/manifest.json")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Files as they land on disk.
DEST="$WORK/root/Library/Application Support/Origo/Grotta Harness"
mkdir -p "$DEST" "$WORK/root/Library/LaunchAgents"
cp -R "$PAYLOAD" "$DEST/payload"
cp "$HERE/sync.sh" "$HERE/uninstall.sh" "$DEST/"
chmod 755 "$DEST/sync.sh" "$DEST/uninstall.sh"
cp "$HERE/is.origo.grotta-harness.plist" "$WORK/root/Library/LaunchAgents/"
mkdir -p "$WORK/scripts"
cp "$HERE/scripts/postinstall" "$WORK/scripts/postinstall"
cp "$HERE/feed.awk" "$WORK/scripts/feed.awk"
chmod 755 "$WORK/scripts/postinstall"

pkgbuild --root "$WORK/root" --scripts "$WORK/scripts" \
  --identifier is.origo.grotta-harness --version "$VERSION" --install-location / \
  "$WORK/component.pkg"

sed "s/__VERSION__/$VERSION/" "$HERE/distribution.xml" > "$WORK/distribution.xml"
PKG="$OUT/Grotta-for-DeepSeek-Harness-$VERSION.pkg"
if [ -n "${DEVELOPER_ID_INSTALLER:-}" ]; then
  productbuild --distribution "$WORK/distribution.xml" --resources "$HERE/resources" --package-path "$WORK" \
    --sign "$DEVELOPER_ID_INSTALLER" "$PKG"
else
  echo "warning: DEVELOPER_ID_INSTALLER not set; the package is unsigned and macOS will warn users." >&2
  productbuild --distribution "$WORK/distribution.xml" --resources "$HERE/resources" --package-path "$WORK" "$PKG"
fi

if [ -n "${DEVELOPER_ID_INSTALLER:-}" ] && [ -n "${NOTARY_APPLE_ID:-}" ] && [ -n "${NOTARY_TEAM_ID:-}" ] && [ -n "${NOTARY_PASSWORD:-}" ]; then
  xcrun notarytool submit "$PKG" --apple-id "$NOTARY_APPLE_ID" --team-id "$NOTARY_TEAM_ID" --password "$NOTARY_PASSWORD" --wait
  xcrun stapler staple "$PKG"
fi
echo "$PKG"
