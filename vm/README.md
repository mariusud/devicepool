# Workspace VM for Bison

This directory builds `devicepool-bison`, the golden Tart VM that
`devicepool vms` clones for each Bison workspace lease. A clone boots the
`bison` simulator (iPhone 17 on the newest iOS runtime in the image), starts
Metro on port 8081, opens the Bison dev client against it, and runs
`devicepool join ... --workspace bison --once`. When the agent exits after its
lease, the clone shuts itself down and `devicepool vms` deletes it.

## Build

The host needs Tart, Packer and Xcode. Put the secrets in
`~/.config/devicepool/vm.env` (mode 600) or the environment:

```sh
SILO_GIT_TOKEN=...      # read-only token for monilas/silo
MAPBOX_TOKEN=...        # Mapbox DOWNLOADS:READ, for pod install
DEVICEPOOL_URL=https://devicepool.example.com
DEVICEPOOL_TOKEN=...    # from `devicepool join-token` on the broker
```

Then:

```sh
./vm/build.sh
```

The build copies the host's Xcode into the VM (`XCODE_PATH` overrides the
active one), downloads the iOS runtime, clones silo at `main`, runs
`pnpm install`, `expo prebuild`, `pod install` and a Debug simulator build into
`~/DerivedData`, and installs the app. Devicepool comes from this checkout as it
is on disk, uncommitted changes included; set `DEVICEPOOL_REPO` to a git URL or
another path to change that. Other Packer variables, such as `cpu_count` or
`base_image`, take `PKR_VAR_<name>`.

`build.sh` builds into `devicepool-bison-new`, then renames the current image
to `devicepool-bison-old` and the new one to `devicepool-bison`. Run it nightly
from cron or a LaunchAgent. Leases already running keep their own clones.

`nightly.sh` is the script to run nightly. It stops the `com.devicepool.vms`
supervisor to free a VM slot, runs `build.sh`, and starts the supervisor again
however the build ends. A build that runs over `BUILD_TIMEOUT_MINUTES` (240 by
default, waiting for a slot included) is stopped with everything it started, and
the unfinished `devicepool-bison-new` VM is deleted. The same happens when the
nightly job is booted out while it builds.

## Run

```sh
devicepool vms --image devicepool-bison --warm 1 --max 2 --memory-gb 6
```

Inside a clone, `~/boot.log` and `~/metro.log` show what happened at boot.

## Memory and the two-VM limit

macOS runs at most two macOS VMs at once on one host, and `devicepool vms`
takes `--max` up to 2. The nightly build needs one of those two slots, so it
waits until fewer than two VMs run (`BUILD_WAIT_MINUTES`, 180 by default). Two
workspace leases plus a build cannot run together. On the office mini the
`bison-runner` CI VM already holds one slot, which leaves room for one clone or
the build, not both.

On the 16 GB office mini, two clones at 8 GB each leave nothing for the host.
Use `--memory-gb 6` for two clones, or run one clone at 8 GB. The build itself
uses 8 GB and 4 cores.
