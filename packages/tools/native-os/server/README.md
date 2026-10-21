# `packages/tools/native-os/server`

**Responsibility:** MCP server exposing OS capabilities. Calls the platform helper binary.

**Owning tasks:** T-100 (module layout and the macOS helper bridge), T-101, T-102, T-103, T-104, T-105, T-130

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/native-os`. No npm dependencies yet, so `pnpm install --frozen-lockfile` stays valid. Importing `@omnis/capability-spec` or `@omnis/shared` needs those `workspace:*` links in this `package.json` and a lockfile regeneration by the integrator.

T-100 added the group files and `registerNativeOs`. Each group exports an empty `register`. Later tasks fill only their own file. `createNativeOsRegistry()` stays empty until the integrator points `register` at the group adder, so T-100's registry test keeps passing.

T-102 display lives in `src/groups/display.ts`. `register` stays empty; the integrator replaces it with `addDisplayCapabilities(server)`. The three capabilities are tier 1: `native.display.set_brightness` (T0, T4), `native.display.night_shift` (T0, T4), and `native.display.set_mode` (T0). Brightness is read before it is written. An external monitor the bridge reports as DDC returns `E_UNSUPPORTED`. An unconfirmed mode change reverts after 15 seconds. `spaces: true` returns `E_UNSUPPORTED` with the ADR-0001 virtual-desktop explanation. Tests fake the bridge and do not change the real display, Spaces, or brightness.

`spawnHelper` (`src/bridge.ts`) speaks the macOS helper's newline JSON protocol. Stderr is discarded. The parent environment is not passed through; tests set `OMNIS_PERMISSION_FIXTURE`.
