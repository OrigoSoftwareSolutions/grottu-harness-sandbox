#!/bin/sh
# Removes the Origo Grótta Harness installer files from this Mac:
#   sudo "/Library/Application Support/Origo/Grotta Harness/uninstall.sh"
# Users' DeepSeek Harness profiles are left as they are (Origo packages, settings, Grótta model);
# remove those per user in DeepSeek Harness if wanted.
set -u
if [ "$(id -u)" -ne 0 ]; then echo "Run with sudo." >&2; exit 1; fi
AGENT="/Library/LaunchAgents/is.origo.grotta-harness.plist"
for uid in $(ps -axo uid=,comm= | awk '/loginwindow/ {print $1}' | sort -u); do
  launchctl bootout "gui/$uid/is.origo.grotta-harness" >/dev/null 2>&1 || true
done
rm -f "$AGENT"
rm -rf "/Library/Application Support/Origo/Grotta Harness"
rmdir "/Library/Application Support/Origo" 2>/dev/null || true
pkgutil --forget is.origo.grotta-harness >/dev/null 2>&1 || true
echo "Origo Grótta Harness installer files removed."
