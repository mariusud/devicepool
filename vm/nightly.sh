#!/usr/bin/env bash
# Rebuilds the workspace image from today's main, so a PR checkout rarely needs a native rebuild.
# Stops the VM supervisor first, since macOS runs at most two VMs and the build needs a slot.
# However the build ends (done, failed, over BUILD_TIMEOUT_MINUTES, or this job booted out), the
# build is stopped, its half-built VM deleted and the supervisor started again. A build that hung
# used to leave the supervisor down and a Packer VM holding 8 GB until someone noticed.
set -euo pipefail

readonly label=com.devicepool.vms
readonly plist=$HOME/Library/LaunchAgents/$label.plist
# The name build.sh builds into.
readonly build_vm=devicepool-bison-new
readonly limit=${BUILD_TIMEOUT_MINUTES:-240}
domain=gui/$(id -u)
build=

# Stops the build and everything it started (Packer, its plugin, `tart run`), which share this
# script's process group. This script ignores the signal itself.
stop_build() {
	trap '' TERM
	kill -TERM 0 2>/dev/null || true
	for _ in $(seq 15); do
		kill -0 "$build" 2>/dev/null || break
		sleep 1
	done
	local pid
	for pid in $(pgrep -g "$$"); do
		[[ $pid == "$$" ]] || kill -KILL "$pid" 2>/dev/null || true
	done
}

finish() {
	local status=$?
	trap - EXIT TERM INT HUP
	if [[ -n $build ]] && kill -0 "$build" 2>/dev/null; then
		stop_build
		((status != 0)) || status=1
	fi
	if tart get "$build_vm" >/dev/null 2>&1; then
		tart stop "$build_vm" >/dev/null 2>&1 || true
		tart delete "$build_vm" || echo "could not delete the unfinished $build_vm" >&2
	fi
	launchctl bootstrap "$domain" "$plist" 2>/dev/null || launchctl kickstart "$domain/$label" || echo "could not start $label again" >&2
	exit "$status"
}
trap finish EXIT
# launchctl bootout sends TERM and kills what is left 20 seconds later; finish fits in that.
trap 'exit 143' TERM INT HUP

launchctl bootout "$domain/$label" 2>/dev/null || true
# The supervisor deletes its VMs on exit; give it time.
for _ in $(seq 60); do
	pgrep -f "main.ts vms" >/dev/null || break
	sleep 2
done

# In the background, so the time limit and TERM are seen while it runs.
"$(dirname "$0")/build.sh" &
build=$!
deadline=$((SECONDS + limit * 60))
while kill -0 "$build" 2>/dev/null; do
	sleep 1
	if ((SECONDS >= deadline)) && kill -0 "$build" 2>/dev/null; then
		echo "the image build ran over $limit minutes (BUILD_TIMEOUT_MINUTES); stopping it" >&2
		exit 124
	fi
done
build_status=0
wait "$build" || build_status=$?
build=
exit "$build_status"
