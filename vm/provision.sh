#!/usr/bin/env bash
set -euo pipefail
# CocoaPods fails on a non-UTF-8 locale, which non-interactive shells get.
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

readonly host_tmp='/Volumes/My Shared Files/hosttmp'
readonly silo=$HOME/silo
readonly app_dir=$silo/bison
readonly silo_mirror="/Volumes/My Shared Files/silo"
readonly derived=$HOME/DerivedData
readonly app=$derived/Build/Products/Debug-iphonesimulator/bison.app
readonly bundle_id=com.monil.bison
readonly state_dir=$HOME/.devicepool

require_env() {
        local name
        for name in "$@"; do
                [[ -n ${!name:-} ]] || {
                        echo "missing required environment variable: $name" >&2
                        exit 1
                }
        done
}

brew_env() {
        eval "$(/opt/homebrew/bin/brew shellenv)"
        export PATH="$HOME/.local/bin:$PATH"
}

install_xcode() {
        require_env XCODE_APP

        sudo tar -xf "$host_tmp/devicepool-xcode.tar" -C /Applications
        sudo xcode-select --switch "/Applications/$XCODE_APP"
        sudo xcodebuild -license accept
        sudo xcodebuild -runFirstLaunch
        sudo xcodebuild -downloadPlatform iOS
        sudo xcodebuild -downloadComponent MetalToolchain
}

install_tools() {
        local developer_dir
        developer_dir=$(xcode-select -p)

        NONINTERACTIVE=1 /bin/bash -c \
                "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
        brew_env
        brew install --quiet node jq cocoapods watchman pipx
        brew tap facebook/fb
        # Newer Homebrew refuses third-party taps until trusted.
        brew trust facebook/fb 2>/dev/null || true
        brew install --quiet idb-companion
        pipx install fb-idb
        # Pinned to silo's packageManager; pnpm switches itself for other repos.
        npm install -g pnpm@10.20.0

        # Homebrew may switch xcode-select to the Command Line Tools.
        sudo xcode-select --switch "$developer_dir"

        printf 'eval "$(/opt/homebrew/bin/brew shellenv)"\nexport PATH="$HOME/.local/bin:$PATH"\n' >>"$HOME/.zprofile"
        sudo pmset -a sleep 0 displaysleep 0 disksleep 0
        sudo mdutil -a -i off
}

build_app() {
        require_env SILO_REF MAPBOX_TOKEN SIMULATOR_DEVICE
        brew_env

        printf 'machine api.mapbox.com\n  login mapbox\n  password %s\n' "$MAPBOX_TOKEN" >"$HOME/.netrc"
        chmod 600 "$HOME/.netrc"

        # origin is the host's read-only silo mirror, so the guest never holds a GitHub token.
        git clone --branch "$SILO_REF" "$silo_mirror" "$silo"

        cd "$app_dir"
        pnpm install --frozen-lockfile
        # ios/ is gitignored (CNG), so a fresh clone has to generate it.
        CI=1 pnpm exec expo prebuild --platform ios --no-install
        # Xcode's script phases source this file, the agent's rebuilds included.
        printf 'export NODE_BINARY=%s\nexport SENTRY_DISABLE_AUTO_UPLOAD=true\n' "$(command -v node)" >ios/.xcode.env.local
        (cd ios && pod install)
        # Same arguments as the agent's rebuild in packages/agent/src/workspace.ts, so its builds stay incremental.
        xcodebuild \
                -workspace ios/bison.xcworkspace -scheme bison -configuration Debug \
                -sdk iphonesimulator -derivedDataPath "$derived" -quiet build

        create_simulator
}

create_simulator() {
        local device_type runtime udid
        device_type=$(xcrun simctl list devicetypes -j |
                jq -r --arg name "$SIMULATOR_DEVICE" '.devicetypes[] | select(.name == $name) | .identifier')
        runtime=$(xcrun simctl list runtimes -j |
                jq -r '[.runtimes[] | select(.isAvailable and (.name | startswith("iOS")))]
                        | sort_by(.version | split(".") | map(tonumber)) | last | .identifier')
        [[ -n $device_type && $runtime != null ]] || {
                echo "no $SIMULATOR_DEVICE device type or iOS runtime" >&2
                exit 1
        }

        # The agent offers the booted simulator, else the first one; keep exactly one.
        xcrun simctl delete all
        udid=$(xcrun simctl create bison "$device_type" "$runtime")
        xcrun simctl bootstatus "$udid" -b
        xcrun simctl spawn "$udid" defaults write com.apple.WebUI AutoFillPasswords -int 0
        xcrun simctl install "$udid" "$app"
        # Skips the dev menu onboarding sheet on first open.
        xcrun simctl spawn "$udid" defaults write "$bundle_id" EXDevMenuIsOnboardingFinished -bool YES
        xcrun simctl shutdown "$udid"
}

configure_guest() {
        require_env DEVICEPOOL_REPO BROKER_URL AGENT_TOKEN
        brew_env

        if [[ -f $host_tmp/devicepool-src.tar ]]; then
                mkdir -p "$HOME/devicepool"
                tar -xf "$host_tmp/devicepool-src.tar" -C "$HOME/devicepool"
        else
                git clone "$DEVICEPOOL_REPO" "$HOME/devicepool"
        fi
        (cd "$HOME/devicepool" && pnpm install --frozen-lockfile)
        node "$HOME/devicepool/packages/devicepool/src/main.ts" doctor || true

        install -d -m 700 "$state_dir"
        (
                umask 077
                printf 'DEVICEPOOL_URL=%q\nDEVICEPOOL_TOKEN=%q\n' \
                        "$BROKER_URL" "$AGENT_TOKEN" >"$state_dir/secrets"
        )
        # Mapbox only matters for the image's pod install; PR code in a lease must not read it.
        rm -f "$HOME/.netrc"

        local user
        user=$(id -un)
        printf '%s ALL=(root) NOPASSWD: /sbin/shutdown -h now\n' "$user" >/tmp/devicepool-shutdown
        sudo visudo -cf /tmp/devicepool-shutdown
        sudo install -o root -g wheel -m 440 /tmp/devicepool-shutdown /etc/sudoers.d/devicepool-shutdown
        rm /tmp/devicepool-shutdown

        install -m 755 /tmp/devicepool-boot.sh "$HOME/boot.sh"
        mkdir -p "$HOME/Library/LaunchAgents"
        # A LaunchAgent in the auto-login Aqua session, since the simulator needs a GUI session.
        cat >"$HOME/Library/LaunchAgents/com.devicepool.workspace.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.devicepool.workspace</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$HOME/boot.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
EOF
        plutil -lint "$HOME/Library/LaunchAgents/com.devicepool.workspace.plist"

        xcrun simctl shutdown all || true
        rm -f "$HOME/boot.log"
}

update_app() {
        require_env SILO_REF MAPBOX_TOKEN
        # The image's login script may have started a lease before the build share mounted; SIGKILL skips its shutdown trap.
        pkill -9 -f 'boot\.sh' || true
        pkill -9 -f 'expo start|devicepool' || true
        brew_env
        printf 'machine api.mapbox.com\n  login mapbox\n  password %s\n' "$MAPBOX_TOKEN" >"$HOME/.netrc"
        chmod 600 "$HOME/.netrc"

        cd "$silo"
        git fetch --no-tags origin "$SILO_REF"
        git checkout --force FETCH_HEAD
        cd "$app_dir"
        pnpm install --frozen-lockfile
        CI=1 pnpm exec expo prebuild --platform ios --no-install
        printf 'export NODE_BINARY=%s\nexport SENTRY_DISABLE_AUTO_UPLOAD=true\n' "$(command -v node)" >ios/.xcode.env.local
        (cd ios && pod install)
        xcodebuild \
                -workspace ios/bison.xcworkspace -scheme bison -configuration Debug \
                -sdk iphonesimulator -derivedDataPath "$derived" -quiet build

        local udid
        udid=$(xcrun simctl list devices -j | jq -r '[.devices[][] | select(.name == "bison")][0].udid')
        xcrun simctl bootstatus "$udid" -b
        xcrun simctl install "$udid" "$app"
        xcrun simctl shutdown all || true
        rm -f "$HOME/.netrc" "$HOME/boot.log"
}

case ${PROVISION_PHASE:-} in
update) update_app ;;
xcode) install_xcode ;;
tools) install_tools ;;
app) build_app ;;
configure) configure_guest ;;
*)
        echo "PROVISION_PHASE must be xcode, tools, app, configure, or update" >&2
        exit 1
        ;;
esac
