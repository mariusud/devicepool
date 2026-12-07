#!/usr/bin/env bash
# Rebuilds the workspace image from today's main, so a PR checkout rarely needs a native rebuild.
# Stops the VM supervisor first, since macOS runs at most two VMs and the build needs a slot.
set -euo pipefail

readonly label=com.devicepool.vms
readonly plist=$HOME/Library/LaunchAgents/$label.plist
domain=gui/$(id -u)

launchctl bootout "$domain/$label" 2>/dev/null || true
# The supervisor deletes its VMs on exit; give it time.
for _ in $(seq 60); do
	pgrep -f "main.ts vms" >/dev/null || break
	sleep 2
done
status=0
"$(dirname "$0")/build.sh" || status=$?
launchctl bootstrap "$domain" "$plist"
exit "$status"
