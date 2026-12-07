#!/usr/bin/env bash
# Runs once at login in a workspace clone: simulator, Metro, the app, then the Devicepool agent for one lease.
set -euo pipefail
# CocoaPods fails on a non-UTF-8 locale, which non-interactive shells get.
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

# The host's shared checkout carries the newest boot script; run it instead of this copy.
shared="/Volumes/My Shared Files/devicepool"
# Shares mount a little after login.
for _ in {1..30}; do
	[[ -d "/Volumes/My Shared Files" ]] && break
	sleep 1
done
if [[ -z ${DEVICEPOOL_SHARED_BOOT:-} && -f $shared/vm/boot.sh ]]; then
        DEVICEPOOL_SHARED_BOOT=1 exec bash "$shared/vm/boot.sh"
fi

# An image build mounts "build": no lease, and no shutdown, in that VM.
[[ -d "/Volumes/My Shared Files/build" ]] && exit 0

exec >>"$HOME/boot.log" 2>&1
echo "boot started $(date)"
# One lease per clone: when the agent exits, or anything here fails, the VM goes away.
trap 'echo "boot exited with $? at $(date)"; sudo -n /sbin/shutdown -h now' EXIT

eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$HOME/.local/bin:$PATH"
set -a
# shellcheck disable=SC1091
. "$HOME/.devicepool/secrets"
# The host can share a newer broker URL and token as "config", so they need no image rebuild.
[[ -f "/Volumes/My Shared Files/config/secrets" ]] && . "/Volumes/My Shared Files/config/secrets"
set +a

readonly repo=$HOME/silo
readonly port=8081
readonly bundle_id=com.monil.bison
readonly app=$HOME/DerivedData/Build/Products/Debug-iphonesimulator/bison.app

golden=$(xcrun simctl list devices -j | jq -r '[.devices[][] | select(.name == "bison")][0].udid')
[[ $golden != null ]] || {
        echo "no simulator named bison"
        exit 1
}
# Every VM clone starts with the same simulator; a clone of it gives this lease its own device id.
udid=$(xcrun simctl clone "$golden" "iPhone 17")

xcrun simctl boot "$udid" || true
state=
for _ in $(seq 90); do
        state=$(xcrun simctl list devices -j | jq -r --arg udid "$udid" '.devices[][] | select(.udid == $udid) | .state')
        [[ $state == Booted ]] && break
        sleep 2
done
[[ $state == Booted ]] || {
        echo "simulator $udid did not boot: $state"
        exit 1
}
xcrun simctl bootstatus "$udid"
xcrun simctl get_app_container "$udid" "$bundle_id" >/dev/null 2>&1 || xcrun simctl install "$udid" "$app"

# Without the hostname, --localhost binds [::1] while the manifest says 127.0.0.1 and the dev client times out.
cd "$repo/bison"
REACT_NATIVE_PACKAGER_HOSTNAME=localhost nohup pnpm exec expo start --localhost --port "$port" \
        </dev/null >>"$HOME/metro.log" 2>&1 &
for _ in $(seq 90); do
        curl -fsS "http://localhost:$port/status" 2>/dev/null | grep -q packager-status:running && break
        sleep 2
done
curl -fsS "http://localhost:$port/status" | grep -q packager-status:running || {
        echo "Metro did not start on $port, see ~/metro.log"
        exit 1
}

# The agent opens the app on Metro once it starts, and answers iOS's "Open in" prompt.

# The host can share its Devicepool checkout as "devicepool", so agent fixes reach clones without an image rebuild.
devicepool=$HOME/devicepool
[[ -f $shared/packages/devicepool/src/main.ts ]] && devicepool=$shared

cd "$HOME"
node "$devicepool/packages/devicepool/src/main.ts" join "$DEVICEPOOL_URL" --token "$DEVICEPOOL_TOKEN" \
        --workspace bison --repo "$repo" --bundle-id "$bundle_id" --scheme bison \
        --xcode-workspace bison/ios/bison.xcworkspace \
        --native-path bison/app.config.ts --native-path bison/package.json --native-path bison/pnpm-lock.yaml \
        --native-path bison/patches/ --native-path bison/modules/ \
        --dev-client-url 'monil://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081' \
        --once
