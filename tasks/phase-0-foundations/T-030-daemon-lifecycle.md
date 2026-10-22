# T-030 Daemon lifecycle: no orphans, socket ownership, startup wait (live-run fix)

| Field | Value |
|---|---|
| Phase | Live-run fix |
| Depends on | T-003, T-305, ADR-0010 |
| Target path | `packages/harness/src/daemon/*`, `packages/harness/src/ipc/*` (the server's listen and close), `apps/shell/src-tauri/src/supervisor.rs` (daemon env), `apps/shell/ui/src/ipc/tauriBridge.ts`, their tests |
| Size | S |

## Problem
Seen live on 2026-10-22:
1. **Orphaned daemons.** The shell starts `omnisd` as a process-group leader (setsid). When the owner stops `tauri dev` with Ctrl+C, the shell dies without stopping its supervisor, and the daemon, its watchdog and its 8 tool servers keep running. Three daemons were found running at once.
2. **Socket theft.**
   - A new daemon replaces the socket file. When an old daemon later shuts down, it unlinks the socket *path*, deleting the new daemon's socket.
   - The new daemon then keeps listening on an unlinked inode, and the window shows "the daemon is not reachable" until the daemon is restarted.
3. **Startup errors.** UI calls made while the daemon is still starting, which takes about 10–20 s because indexing runs first, fail with `E_DAEMON_UNAVAILABLE`. The Settings panel and others show "the daemon is not reachable". T-305's controller already waits for `task.list`; nothing else does.

## Requirements
1. **The daemon exits with its host.**
   - The shell's supervisor passes `OMNIS_PARENT_PID=<shell pid>` in the daemon's env.
   - Every second, the daemon checks that the parent is alive (`process.kill(pid, 0)`; ESRCH means gone). It also treats `process.ppid === 1` as gone on Unix.
   - When the parent is gone, the daemon runs its normal graceful shutdown: tasks are checkpointed, tool servers stopped, and the watchdog released.
   - Without `OMNIS_PARENT_PID`, for example in tests or a manual run, only the `ppid === 1` check applies, and only when `OMNIS_PARENT_PID` is unset *and* the daemon was not started detached by a test harness. If that is ambiguous, skip the ppid check when the variable is unset.
   - Use an unref'd timer so the check never keeps the process alive.
2. **Socket ownership on Unix.**
   - After `listen`, record the socket file's `dev` and `ino`.
   - On close, unlink the path only if `lstat(path)` still has the same `dev` and `ino`.
   - On start, unlink an existing path only when connecting to it fails, which means it is stale. A live socket at the path means another daemon is running: fail start with a clear error, "another omnisd is already listening", rather than stealing it.
   - Windows named pipes are unchanged.
3. **The bridge waits during startup.**
   - In `tauriBridge.ts` `call`, when the host returns `E_DAEMON_UNAVAILABLE`, retry every 500 ms for up to 30 s, then throw the error.
   - This is safe because that code only comes from a failed connect, so the request never reached the daemon. Note this in a comment.
   - No other error code is retried.
   - The controller's own startup wait (T-305 fix) may stay or be removed in favour of this. Keep whichever leaves less code, with tests updated.
4. **Tests:**
   - The parent watch triggers shutdown when the fake parent pid disappears, using an injected `isAlive`.
   - The socket close does not unlink a path that now has another inode.
   - Start refuses when a live listener already holds the path, and replaces a stale socket file.
   - The bridge retries `E_DAEMON_UNAVAILABLE`, does not retry other codes, and gives up after the deadline (fake timers).
   - The Rust supervisor sets `OMNIS_PARENT_PID`.

## Acceptance
- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm test` and `cargo test` in `apps/shell/src-tauri` are green.
- [ ] Live, the integrator checks that after Ctrl+C on `tauri dev`, no `daemon/main.ts` process remains within 3 s, and that a restart leaves Settings working with no "not reachable".
