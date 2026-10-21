# `packages/tools/native-os/server`

**Responsibility:** MCP server exposing OS capabilities. Calls the platform helper binary.

**Owning tasks:** T-100 (module layout and the macOS helper bridge), T-101, T-102, T-103, T-104, T-105, T-130

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/native-os`. No npm dependencies yet, so `pnpm install --frozen-lockfile` stays valid. Importing `@omnis/capability-spec` or `@omnis/shared` needs those `workspace:*` links in this `package.json` and a lockfile regeneration by the integrator.

T-100 added the group files and `registerNativeOs`. T-105 fills `groups/apps.ts` (launch, SIGTERM, SIGKILL, tile, focus, and the virtual-desktop limitation). The other group modules still register nothing. `bindAppsBridge` attaches a helper session; until that helper implements the app methods, those calls return `E_UNSUPPORTED`. Virtual desktops do not call the helper.

`spawnHelper` (`src/bridge.ts`) speaks the macOS helper's newline JSON protocol. Stderr is discarded. The parent environment is not passed through; tests set `OMNIS_PERMISSION_FIXTURE`.
