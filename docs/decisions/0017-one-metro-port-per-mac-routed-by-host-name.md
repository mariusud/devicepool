# 0017. One Metro port per Mac, routed by host name

- **Status:** Accepted
- **Date:** 2026-12-14
- **Amends:** the Metro tunnel in [the design](../design.md), where each lease's tunnel has only its own free port

## Context

Each tunnel listens on a free port, and the client learns the port only when the tunnel is ready.
An Expo dev server writes the bundle URL's port into the manifest when it starts: the port of
`EXPO_PACKAGER_PROXY_URL` if set, else Metro's own. So Metro could only start after a lease and a
tunnel, with that port in its environment. A service that keeps Metro warm in a sandbox could not
start it ahead of time.

The host name in the manifest comes from the request's Host header. If every lease reached Metro
on port 8081 under its own host name, one Metro started early would serve any lease.

`*.localhost` resolves to loopback in the iOS simulator, but App Transport Security refuses plain
HTTP to it in an Expo dev client, whose Info.plist allows only local networking
(`NSAllowsLocalNetworking`). That allows IP addresses, names without a dot and `.local` names.

## Decision

- **The iOS agent listens on `127.0.0.1:8081` and `[::1]:8081` while it has at least one tunnel.**
  It reads each connection's request head and hands the connection to the tunnel of the lease the
  Host header names, as a new tunnel connection to the client's Metro. A Host it does not know
  gets HTTP 404 with a message.
- **Each lease's host name is `dp-<host lease id>.local`.** The agent registers it as 127.0.0.1 and
  ::1 with mDNSResponder on that Mac only (`dns-sd -lo -P`), for as long as the tunnel is open.
  Nothing is announced on the network. Both address families are registered, or every lookup
  waits about two seconds for the missing one.
- **The tunnel's `ready` message adds `hostname` and `url`** (`http://dp-<id>.local:8081`). A client
  runs Metro on 8081 with no proxy URL and opens the app at `url`. The per-lease `port` is
  unchanged, so older clients keep working.
- **The agent leaves 8081 alone when something already answers there**, such as a developer's
  own Metro on the first Mac. macOS lets a listener on 127.0.0.1 take local traffic from a server
  on `*:8081`, so the agent connects first and only listens if nothing answers. The `ready`
  message then has no `hostname`, and clients use `port` as before.

## Consequences

- Metro can start before anyone leases a simulator.
- As with the per-lease port, another lease's app on the same Mac can reach the shared port. Teams
  that do not trust each other's apps still use separate Macs.
- Android emulators do not use the shared port. `adb reverse` already gives each emulator 8081.
