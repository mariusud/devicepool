#!/usr/bin/env bash
# Rebuilds the devicepool-bison golden VM, from the previous one when there is one. Safe to run
# nightly: leases run in their own clones.
set -euo pipefail

readonly image=devicepool-bison
readonly new=$image-new
readonly old=$image-old
readonly env_file=${DEVICEPOOL_VM_ENV:-$HOME/.config/devicepool/vm.env}

cd "$(dirname "$0")"

die() {
        echo "$*" >&2
        exit 1
}

running_vms() {
        tart list --format json | python3 -c '
import json, sys
print(sum(vm.get("Running") is True or vm.get("State") == "running" for vm in json.load(sys.stdin)))'
}

vm_exists() {
        tart get "$1" >/dev/null 2>&1
}

[[ -f $env_file ]] && . "$env_file"
for name in MAPBOX_TOKEN DEVICEPOOL_URL DEVICEPOOL_TOKEN; do
        [[ -n ${!name:-} ]] || die "missing $name (set it in the environment or $env_file)"
done
command -v tart >/dev/null || die "tart is not installed"
command -v packer >/dev/null || die "packer is not installed"

xcode=${XCODE_PATH:-$(xcode-select -p)}
xcode=${xcode%/Contents/Developer}
[[ $xcode == *.app && -d $xcode ]] || die "no Xcode at $xcode; set XCODE_PATH"

# Packer passes PKR_VAR_* to the build, which keeps the secrets out of `ps`.
export PKR_VAR_vm_name=$new
export PKR_VAR_xcode_path=$xcode
export PKR_VAR_devicepool_repo=${DEVICEPOOL_REPO:-$(cd .. && pwd)}
[[ -z ${SILO_MIRROR:-} ]] || export PKR_VAR_silo_mirror=$SILO_MIRROR
export PKR_VAR_mapbox_token=$MAPBOX_TOKEN
export PKR_VAR_broker_url=$DEVICEPOOL_URL
export PKR_VAR_agent_token=$DEVICEPOOL_TOKEN

# macOS runs at most two macOS VMs at once; the build needs one of them.
waited=0
while (($(running_vms) >= 2)); do
        ((waited < ${BUILD_WAIT_MINUTES:-180})) || die "two VMs still running after $waited minutes"
        sleep 60
        waited=$((waited + 1))
done

if vm_exists "$new"; then
        tart delete "$new"
fi
# From the last image, only main, its dependencies and an incremental build change. FULL=1, or no
# image yet, starts again from bare macOS (Xcode or macOS upgrades).
if [[ ${FULL:-} != 1 ]] && vm_exists "$image"; then
        template=update.pkr.hcl
        export PKR_VAR_base_image=$image
else
        template=workspace.pkr.hcl
fi
echo "building $new from $template"
packer init "$template"
packer build "$template"

# Leases run in dp-ws-* clones, so renaming or deleting the golden VMs never touches one in use.
if vm_exists "$old"; then
        tart delete "$old"
fi
if vm_exists "$image"; then
        tart rename "$image" "$old"
fi
tart rename "$new" "$image"
echo "built $image; the previous image is $old"
