# `packages/shared`

**Responsibility:** Logger, ids, errors, and the MCP tool-server kit (define once, serve over MCP stdio, contract tests).

**Owning tasks:** T-002

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/shared`. Imports nothing inside this repo (ADR-0002). Capability metadata is passed in; this package does not import `@omnis/capability-spec`.

## Kit

`defineTool` is the one definition. `assertCapabilityContract` rejects a definition that omits `tier`, `dry_run`, or `idempotency_key`, and rejects a mutation whose `dry_run` is not `true`. `attachToolServer` speaks newline-delimited JSON-RPC (`initialize`, `tools/list`, `tools/call`) on a pair of streams. `exampleEcho` is the read-only stub (`example.echo`).

A mutation call must send `idempotency_key`. The same key and the same arguments return the cached result and do not run the handler again. The same key with different arguments returns `E_DENIED` and does not run. A dry run does not consume the live key. Handler exceptions are replaced with `tool handler failed` so the message cannot carry a secret out on stdout.

`createLogger` redacts before write. The default sink is a no-op. `{{cred:name}}` references are kept.

## Platform layer (`@omnis/shared/platform`, T-403, ADR-0010)

One place for everything that differs between macOS, Linux and Windows. Callers never test `process.platform`, `/tmp`, `HOME` or a leading `/` themselves. Every function takes a `PlatformInfo { os, env, homedir, tmpdir?, uid?, username }` as its last argument (default: this machine, `currentPlatform()`), so tests run Windows and Linux cases on a Mac. `packages/platform-rs/tests/contract.json` is the shared case list; `platform.test.ts` runs every case against it and the Rust crate runs the same ones.

| Function | Result |
|---|---|
| `dataDir()` | `OMNIS_DATA_DIR`, else `~/.omnis` (macOS), `$XDG_DATA_HOME or ~/.local/share` + `/omnis` (Linux; a relative `XDG_DATA_HOME` is ignored), `%LOCALAPPDATA%\Omnis` (Windows) |
| `runtimeDirPath()` / `runtimeDir()` | `OMNIS_RUNTIME_DIR`, else `<tmpdir>/omnis` (macOS), `$XDG_RUNTIME_DIR/omnis` or `/tmp/omnis-<uid>` (Linux), `%LOCALAPPDATA%\Omnis\run` (Windows). `runtimeDir()` also creates it 0700 and refuses a symlink, a foreign owner or loose bits (`RuntimeDirError`, code `E_RUNTIME_DIR`). |
| `ipcAddress(name)` | `<runtime>/<name>.sock`, or `\\.\pipe\omnis-<user>-<name>` on Windows (user sanitised to `[A-Za-z0-9_-]`) |
| `isAbsolutePath(p)` | OS rule. On Windows a drive plus separator, or UNC; `/Users/x` and `C:x` are not absolute. `isRootedPath(p)` is true for a path of either OS (for "must be relative" guards). |
| `knownFolders()`, `resolveRoot()` | Desktop, Documents, Downloads (`USERPROFILE` on Windows, `~/.config/user-dirs.dirs` on Linux, with fallbacks). `resolveRoot` expands `known:documents`, `~`, `~/x`. |
| `baseEnv(extra?)`, `defaultSearchPath()` | Helper-child env: the default PATH (`/usr/bin:/bin` macOS, `+:/usr/local/bin` Linux, `%SystemRoot%\System32;%SystemRoot%` Windows), the Windows system variables, then `extra`. Nothing else from the parent. |
| `childEnvNames()` | The allowlist the launcher copies into tool servers. |
| `helperBinary(env)` | `OMNIS_NATIVE_HELPER`, else the alias `OMNIS_MACOS_HELPER`. |
| `killTree(pid)`, `processGroupOf(pid)` | Group kill on Unix, `taskkill /T /F` on Windows (until the helper has `proc.kill_tree`); pgid from `/proc/<pid>/stat` on Linux, `ps` on macOS. |

`no-slash-checks.test.ts` fails the build if `startsWith('/')` reappears in TypeScript outside archive member names and OOXML part names.

## Questions

Shared cannot import the contract package, so the kit checks the contract fields itself instead of calling `defineCapability`. Callers that already used `defineCapability` pass those fields through. No extra tier, rung, or error code was added. The four tool error codes match the contract.
