#!/bin/sh
# Origo harness installer for macOS.
# Runs the @origo/installer package with DeepSeek Harness's own bundled Node and pnpm,
# so nothing else needs to be installed on the machine.
#
#   sh install.sh install                       (the app then asks for the connection details)
#   sh install.sh install --config tenant.json  (pre-fills them from your administrator's file)
#   sh install.sh update
#   sh install.sh status
#
# Environment (all optional):
#   DSH_APP     location of DeepSeek Harness.app (default: found automatically)
#   ORIGO_FEED  package feed URL (default: the Origo feed below)
set -eu

FEED="${ORIGO_FEED:-https://pkgs.dev.azure.com/ORIGO_ORG/ORIGO_PROJECT/_packaging/ORIGO_FEED/npm/registry/}"

# Find the app: DSH_APP, the usual folders, then Spotlight by bundle id (wherever it was put).
APP="${DSH_APP:-}"
if [ -z "$APP" ]; then
  for c in "/Applications/DeepSeek Harness.app" "$HOME/Applications/DeepSeek Harness.app"; do
    if [ -d "$c" ]; then APP="$c"; break; fi
  done
fi
if [ -z "$APP" ] && command -v mdfind >/dev/null 2>&1; then
  APP="$(mdfind "kMDItemCFBundleIdentifier == 'com.deepseek.dsh'" | head -n 1)"
fi

DEPS="$APP/Contents/Resources/runtime/primary-runtime/dependencies"
NODE="$DEPS/node/bin/node"
PNPM="$DEPS/pnpm/bin/pnpm.mjs"
if [ -z "$APP" ] || [ ! -x "$NODE" ] || [ ! -f "$PNPM" ]; then
  echo "DeepSeek Harness was not found. Install it first, or set DSH_APP to where it is." >&2
  exit 1
fi

# Resolve relative --config / --source paths before leaving the caller's folder.
ARGS=""
PREV=""
for a in "$@"; do
  case "$PREV" in
    --config|--source|--profile) [ "${a#/}" = "$a" ] && a="$(pwd)/$a" ;;
  esac
  ARGS="$ARGS '$(printf %s "$a" | sed "s/'/'\\\\''/g")'"
  PREV="$a"
done

# A local checkout (--source) runs its own installer; otherwise fetch it from the feed.
SOURCE=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "--source" ]; then SOURCE="$a"; [ "${SOURCE#/}" = "$SOURCE" ] && SOURCE="$(pwd)/$SOURCE"; fi
  PREV="$a"
done
if [ -n "$SOURCE" ]; then
  eval "exec \"\$NODE\" \"\$SOURCE/packages/installer/install.mjs\" $ARGS --app \"\$APP\""
fi

# pnpm reads the feed location from an .npmrc in its working folder.
WORK="$(mktemp -d)"
printf '@origo:registry=%s\n' "$FEED" > "$WORK/.npmrc"
cd "$WORK"
eval "exec \"\$NODE\" \"\$PNPM\" dlx @origo/installer $ARGS --registry \"\$FEED\" --app \"\$APP\""
