# T-403 TypeScript platform layer, IPC token, portable paths

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave A) |
| Depends on | ADR-0010 |
| Target path | `packages/shared/src/platform/` (new), `packages/harness/src/{ipc,daemon,launcher,credentials}`, tool packages' path checks, `config/tool-servers.json`, `docker/`, root scripts (report, don't edit root `package.json`) |
| Size | L |
| Parallel with | T-404 (Rust host; same ADR contract), T-410 (Rust Linux helper) |

## Goal
Every TypeScript part of Omnis runs on macOS, Linux and Windows through one platform layer. Behaviour on macOS is unchanged, apart from the IPC hello token. The whole suite is green inside a Linux container.

## Requirements
1. **`@omnis/shared/platform`.** Every function takes an injectable `PlatformInfo {os, env, homedir, uid?, username}` so tests can run Windows and Linux cases on this Mac.
   - **Directories:** `dataDir()` and `runtimeDir()` exactly as in the ADR-0010 table. `runtimeDir()` creates and owner-checks the dir with mode 0700 on Unix, as `harness/src/launcher/runtime-dir.ts` does today; move that code here.
   - **Addresses:** `ipcAddress(name)`.
   - **Paths and roots:** `isAbsolutePath()`, `knownFolders()` (Desktop, Documents, Downloads; on Windows via `USERPROFILE`, on Linux via `xdg-user-dir`-style `~/.config/user-dirs.dirs` parsing with fallbacks), `expandHome()`.
   - **Environment:** `baseEnv(extra?)` gives the per-platform child env allowlist (ADR-0010 §5). `defaultSearchPath()` gives the PATH for helper children: `/usr/bin:/bin` on macOS (unchanged), `/usr/bin:/bin:/usr/local/bin` on Linux, and `%SystemRoot%\System32;%SystemRoot%` on Windows.
   - **Processes:** `killTree(pid)` (group kill on Unix; on Windows `taskkill /T /F /PID` via `execFile` until the helper's `proc.kill_tree` exists) and `processGroupOf(pid)`, which reads `/proc/<pid>/stat` on Linux and `ps` on macOS.
   - **Helper discovery:** `helperBinary(env)` reads `OMNIS_NATIVE_HELPER`, falling back to the `OMNIS_MACOS_HELPER` alias.
2. **IPC.**
   - The server listens on `ipcAddress('omnisd')`. Socket-file steps (`chmod`, unlink, stale check) run only on Unix.
   - When `OMNIS_IPC_TOKEN` is set, the first message on a connection must be `ipc.hello {token}`, compared in constant time. Anything else, or a wrong token, closes the connection without a reply.
   - The Node client sends the hello when it has a token. Dev runs without a token keep today's behaviour and log one warning.
   - Add an internal method `daemon.halt`, which aborts all tasks like SIGUSR2. It is accepted only on a hello-authenticated connection and is never in `allowed-methods.json`.
   - The browser bridge relay uses `ipcAddress('bridge')`.
3. **Daemon and launcher.**
   - `daemon/main.ts` uses `dataDir()` and `runtimeDir()` and reads `OMNIS_ROOTS` as a JSON array; reject a non-array with a clear error.
   - Signal handlers are installed only where the signal exists.
   - Launcher:
     - `BASE_ENV` comes from `baseEnv()`;
     - the leader check uses `processGroupOf` and is skipped on Windows;
     - manifest roots accept `isAbsolutePath` or `~`, so Windows paths pass;
     - entries with a `platforms` list that excludes the current OS are skipped, and the reason appears in `status`.
4. **Paths across tools.**
   - Replace every `startsWith('/')` absolute-path check in TypeScript with `isAbsolutePath`. The ADR survey names each place: `shared/src/kit/stdio.ts`, launcher manifest, `dev-infra/shell/decide.ts`, `env/profile.ts`, UI `localSettings.ts`, and others. Keep the macOS `/var` → `/private/var` handling, guarded to darwin.
   - Replace `os.tmpdir()/omnis` uses with `runtimeDir()`.
   - Replace hard-coded `PATH: '/usr/bin:/bin'` in helper-spawning clients with `defaultSearchPath()` and `baseEnv()`:
     - `harness/credentials/helper-keychain.ts`
     - `comms/gateway/keychain-store.ts`
     - `files-media/media/helper-client.ts`
     - `gui-automation/server-support.ts`
     - `dev-infra/docker/runner.ts`
     - `dev-infra/cloud/execute.ts`

     Leave `native-os/server`; T-405 owns it.
   - Use `helperBinary()` everywhere a helper path is read, except `native-os/server`.
5. **Config.**
   - Add `platforms` to every `config/tool-servers.json` entry: `native-os` lists all three, `gui-automation` is darwin-only for now, and so on.
   - Replace the `~/Documents`-style default roots with a `"known:documents"` token that the launcher resolves through `knownFolders()`.
   - `requiredEnv`/`optionalEnv` accept the new helper var name, and the alias satisfies them.
6. **Tests on Linux.**
   - Every test that compiles Swift or needs a macOS binary gets `describe.skipIf(process.platform !== 'darwin')`. The ADR survey §7 lists them; leave `packages/tools/native-os/server` tests to T-405.
   - Replace `#!/bin/sh` fixtures only where they block Linux (they work on Linux; Windows comes later).
   - Add `docker/linux-test.Dockerfile` (`node:22-bookworm`, pnpm 12.14.0, ripgrep, and the tools the suite expects) and `docker/linux-test.sh`. The script copies the repo without `node_modules`, installs with the frozen lockfile, and runs lint, typecheck and `pnpm test`.
   - Report the root script `test:linux` for the integrator to add.
   - The suite must pass both on macOS and in the container.

## Acceptance
- [ ] Platform-layer unit tests cover macOS, Linux and Windows cases through an injected `PlatformInfo`.
- [ ] IPC: a wrong token or no hello closes the connection; `daemon.halt` is refused unauthenticated and absent from the allowlist (tests).
- [ ] No `startsWith('/')` absolute-path check is left in TypeScript outside archive and OOXML part names (grep test).
- [ ] The full suite is green on macOS and in `docker/linux-test.sh` (paste both summaries).
- [ ] Lint and typecheck green; READMEs updated (shared/platform, ipc, launcher).
