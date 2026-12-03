#!/bin/sh
# Origo Grótta Harness: per-user sync (macOS).
#
# Runs as the signed-in user: from the LaunchAgent at login and every few minutes, and once from
# the package's postinstall. Brings this user's DeepSeek Harness profile to the newest Origo
# release on the feed that is tested with the DeepSeek Harness on this Mac (the release bundled
# with the installer is only an offline fallback). Waits quietly while DeepSeek Harness has not
# been opened yet. Never fails loudly.
set -u

HERE="${ORIGO_HARNESS_HOME:-/Library/Application Support/Origo/Grotta Harness}"
PAYLOAD="$HERE/payload"
LOG_DIR="$HOME/Library/Logs/Origo"
LOG="$LOG_DIR/grotta-harness.log"
mkdir -p "$LOG_DIR"
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$LOG"; }

# DeepSeek Harness, wherever it is installed.
APP="${DSH_APP:-}"
if [ -z "$APP" ]; then
  for c in "/Applications/DeepSeek Harness.app" "$HOME/Applications/DeepSeek Harness.app"; do
    if [ -d "$c" ]; then APP="$c"; break; fi
  done
fi
if [ -z "$APP" ] && command -v mdfind >/dev/null 2>&1; then
  APP="$(mdfind "kMDItemCFBundleIdentifier == 'com.deepseek.dsh'" 2>/dev/null | head -n 1)"
fi
if [ -z "$APP" ] || [ ! -d "$APP" ]; then
  log "DeepSeek Harness is not installed yet; will try again later."
  exit 0
fi

DEPS="$APP/Contents/Resources/runtime/primary-runtime/dependencies"
NODE="$DEPS/node/bin/node"
[ -x "$NODE" ] || NODE="$DEPS/node/node"
if [ ! -x "$NODE" ]; then
  log "DeepSeek Harness at $APP has no bundled Node where expected ($DEPS/node); cannot install."
  exit 0
fi

set -- sync --bundle "$PAYLOAD" --app "$APP"
[ -f "$HERE/tenant.json" ] && set -- "$@" --config "$HERE/tenant.json"

OUTPUT="$("$NODE" "$PAYLOAD/install.mjs" "$@" 2>&1)"
STATUS=$?
printf '%s\n' "$OUTPUT" | while IFS= read -r line; do log "$line"; done

case $STATUS in
  0) : ;;
  3) : ;; # no profile yet: DeepSeek Harness has not been opened; the agent tries again later
  *) log "sync failed with status $STATUS" ;;
esac

# Lines the installer marks for the user become notifications.
printf '%s\n' "$OUTPUT" | sed -n 's/^NOTIFY: //p' | while IFS= read -r note; do
  esc="$(printf '%s' "$note" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  /usr/bin/osascript -e "display notification \"$esc\" with title \"Grótta\"" >/dev/null 2>&1 || true
done
exit 0
