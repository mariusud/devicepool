#!/usr/bin/env bash
# Installs mirror.sh on a host as a LaunchAgent that fetches every minute.
# A loop under KeepAlive, not StartInterval: an idle login session pends interval spawns, so a
# timer job stops fetching while nobody uses the host.
# Usage: install-mirror.sh user@host
set -euo pipefail

host=${1:?usage: install-mirror.sh user@host}
ssh_opts=(-i "$HOME/.ssh/macci-mini" -o ConnectTimeout=20)

ssh "${ssh_opts[@]}" "$host" 'mkdir -p ~/devicepool-ws/vm'
scp "${ssh_opts[@]}" "$(dirname "$0")/mirror.sh" "$host:devicepool-ws/vm/"
ssh "${ssh_opts[@]}" "$host" bash -s <<'REMOTE'
set -euo pipefail
label=com.devicepool.silo-mirror
plist=$HOME/Library/LaunchAgents/$label.plist
cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>while :; do /bin/bash $HOME/devicepool-ws/vm/mirror.sh; sleep 60; done</string></array>
  <key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$HOME/devicepool-ws/mirror.log</string>
  <key>StandardErrorPath</key><string>$HOME/devicepool-ws/mirror.log</string>
</dict></plist>
EOF
plutil -lint "$plist"
domain=gui/$(id -u)
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
# Bootstrapped from ssh, the job loads but may not start until kicked.
launchctl kickstart -k "$domain/$label"
sleep 15
ls -la "$HOME/silo-mirror.git/FETCH_HEAD"
REMOTE
