# `packages/tools/native-os/server`

**Responsibility:** MCP server exposing OS capabilities. Calls the platform helper binary.

**Owning tasks:** T-100 (module layout and the macOS helper bridge), T-101, T-102, T-103, T-104, T-105, T-130

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/native-os`. No npm dependencies yet, so `pnpm install --frozen-lockfile` stays valid. Importing `@omnis/capability-spec` or `@omnis/shared` needs those `workspace:*` links in this `package.json` and a lockfile regeneration by the integrator.

T-100 added the group files and `registerNativeOs`. T-103 fills `groups/connectivity.ts`. The other groups still export an empty `register`.

## Connectivity (T-103)

`createConnectivityTools` defines `native.net.wifi` (T0), `native.net.bluetooth` (T0, T4), `native.net.hotspot` (T4), `native.net.airplane` (T0), `native.input.tune` (T0, T4), and `native.storage.eject` (T0). Each is tier 1 with `dry_run` and an idempotency key. No closed-set escalation trigger applies, and an argument cannot lower the tier. `register` stays empty so the integrator-owned registry test still sees no capabilities.

Wi-Fi connect accepts only `{{cred:name}}`. The broker resolves it into the helper request. A raw password is `E_DENIED` and is not copied into the result, the error, or the log. Airplane mode turns Wi-Fi and Bluetooth off and restores the radios captured before the first on. A second on does not replace that snapshot. Cellular is `absent`. Eject lists blocking processes as pid and name and does not eject while any remain. Keyboard backlight without a public API returns `E_UNSUPPORTED` and does not write the other input settings. Hotspot always returns `E_UNSUPPORTED`: `Hotspot setup (UC-SYS-010): System Settings via GUI, grade C.`

The default session does not spawn. Tests inject a fake session. This package still has no npm dependency on `@omnis/capability-spec` or `@omnis/shared`.

`spawnHelper` (`src/bridge.ts`) speaks the macOS helper's newline JSON protocol. Stderr is discarded. The parent environment is not passed through; tests set `OMNIS_PERMISSION_FIXTURE`.
