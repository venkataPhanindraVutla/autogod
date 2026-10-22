# `packages/harness/src/launcher`

**Responsibility:** Start every enabled tool server named in `config/tool-servers.json` as an MCP stdio child, index its capabilities in the retriever, supervise it, and share the per-user lock and heartbeat paths with the watchdog and gui-automation.

**Owning task:** T-017

**Import rules:** this folder never imports `packages/tools`. It knows tool servers only as manifest entries (a spawn command) and speaks MCP to them.

## Manifest (`config/tool-servers.json`, Zod: `manifest.ts`)

`version`, optional `watchdog { enabled, command, args, timeoutMs }`, and `servers[]` with `id`, `command`, `args`, `cwd` (relative to the manifest), `enabled`, `platforms` (a subset of `darwin`, `linux`, `win32`; absent means all), `requiredEnv`, `optionalEnv` (copied to the child only when set; never skips the server), `env`, `grantedRoots` (absolute for this OS, `~/`, or `known:desktop|documents|downloads`, resolved through the platform layer's `knownFolders()`). `OMNIS_NATIVE_HELPER` and its alias `OMNIS_MACOS_HELPER` satisfy each other in `requiredEnv`/`optionalEnv`, and a server that names either gets both. The committed manifest runs the TypeScript sources with `config/ts-register.mjs` (there is no build step); a packaged build changes only `command` and `args`.

Server grouping (one process per domain): `native-os`, `files-media` (search, crud, archive, convert, storage), `dev-infra` (shell, env, git, test, http, docker, cloud, codex), `browser` (agent-browser), `comms` (gateway), `docs` (docx, xlsx, pdf), `gui-automation`. The domain entry sits in the server folder (`packages/tools/<server>/server.ts`) so it may import its own sub-packages and nothing else.

## Start

0. The process-group leader check reads the pgid through `processGroupOf` (`/proc` on Linux, `ps` on macOS) and is skipped on Windows, where the shell uses Job Objects.
0. A server whose `platforms` list excludes this OS is `skipped` with the reason `not available on <os> (runs on …)`.
1. A server with an unset `requiredEnv` variable is `skipped`, with the reason in `status()`. Other servers still start.
2. Each remaining server is spawned (no shell, allowlisted environment from `childEnvNames()`: `PATH HOME USER LANG LC_ALL TMPDIR SHELL` on macOS, plus the `XDG_*` and display/bus variables on Linux, the system variables on Windows; then `requiredEnv`, `env`, and `OMNIS_*` below), initialised, and listed.
3. Every tool carries its capability contract in `tools/list` `_meta["omnis/capability"]` (the kit writes it). It is validated with `CapabilitySchema`; a tool without one is refused (`E_BAD_CAPABILITY`).
4. A capability id offered by two servers (or twice by one) refuses the whole start (`E_DUPLICATE_CAPABILITY`, naming both servers). Any failure stops every child already started.
5. All capabilities go to `retriever.index` in one batch. The heartbeat starts, then the watchdog. A watchdog that cannot be spawned fails the start.

## Supervision

A child that exits is `down`: its capabilities report unavailable and `callTool` returns `E_UNSUPPORTED`. It restarts after `min(maxMs, baseMs * 2^n)` (500 ms, 30 s cap by default; `n` resets after 30 s of uptime). No more than `maxRestartsPerMinute` (default 5) restart attempts in any 60 s; beyond that the server is `failed` and stays down. A restart must offer the same capability ids it was indexed with, otherwise it is `failed`.

## Runtime directory

`ensureRuntimeDir()`: the platform layer's `runtimeDir()` (`<os.tmpdir()>/omnis` on macOS, `$XDG_RUNTIME_DIR/omnis` or `/tmp/omnis-<uid>` on Linux, `%LOCALAPPDATA%\Omnis\run` on Windows), created 0700, lstat-checked (not a symlink, owned by this user, no group/world bits; a loose directory we own is tightened). `input.lock` and `heartbeat` live inside. Both are given to the watchdog as `--lock` and `--heartbeat`, and to every child as `OMNIS_INPUT_LOCK_PATH`, `OMNIS_HEARTBEAT_PATH`, `OMNIS_RUNTIME_DIR`, `OMNIS_ENFORCE_OWNER_ONLY_DIR=1`; gui-automation passes `enforceOwnerOnlyDir: true` for that path. Other child variables: `OMNIS_SERVER_ID`, `OMNIS_GRANTED_ROOTS` (JSON array).

The heartbeat is epoch milliseconds written by rename, because the watchdog treats an unparseable file as a hang. A clean stop removes it. The watchdog `--pgid` is this process's group (read with `ps`, injectable); omnisd must be the group leader for the kill to cover exactly the tool tree.

## Tests

Fake servers are generated Node scripts in a temp directory (`fake-server.ts`); nothing touches the real OS. `manifest-smoke.test.ts` starts every server in the committed manifest with fake helper and Chromium paths and checks listing only.

## `credentialEnv`

A manifest entry may map child variables to stored credentials: `"credentialEnv": { "OMNIS_BRIDGE_SECRET": "omnis-bridge" }`. When omnisd starts (and on every restart of that server) it reads each name from the credential store the daemon was given (`launcher.credentials`, the helper's Keychain, Credential Manager or Secret Service backend) and sets the variable in the child's environment only. A missing or unreadable credential leaves the variable unset, so the server reports itself unconfigured; the value is never logged. This works the same on every OS.
