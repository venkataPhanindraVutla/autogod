# T-404 Rust host portability (shell and watchdog)

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave A) |
| Depends on | ADR-0010 |
| Target path | `packages/platform-rs/` (new crate `omnis-platform`), `apps/shell/src-tauri`, `apps/watchdog` |
| Size | L |
| Parallel with | T-403 (TypeScript side of the same contract), T-410 |

## Goal
The Tauri shell and the watchdog build and run on macOS, Linux and Windows. They use the ADR-0010 directories, IPC address and token, and process control. macOS behaviour is unchanged apart from the IPC hello.

## Requirements
1. **`omnis-platform` crate.** The same functions as T-403's TypeScript layer, with identical results. A shared test table (`packages/platform-rs/tests/contract.json`) is checked from both sides, and T-403 reads the same file.
   - `data_dir()` and `runtime_dir()` (0700 and owner-checked on Unix), using `dirs`.
   - `ipc_address(name)`, `is_absolute()`, `known_folders()`.
   - `base_env()`.
   - `executable_name(stem)`: adds `.exe` on Windows.
2. **Shell IPC.**
   - Connect with a `UnixStream` on Unix and the tokio named-pipe client on Windows.
   - Generate a 32-byte random token per launch (`getrandom`). Pass it to the daemon as `OMNIS_IPC_TOKEN`, send `ipc.hello` first on every connection, and never expose it to the webview.
   - Pass `OMNIS_ROOTS` as a JSON array.
3. **Supervision.**
   - Unix: unchanged.
   - Windows: the daemon and the voice helper each run in a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, created with `CREATE_NEW_PROCESS_GROUP` and no console window. Quit closes the jobs. Restart backoff is unchanged.
   - Wrap all `libc` use in `#[cfg(unix)]`, with Windows equivalents through `windows-sys`.
4. **Kill switch.**
   - Unix: unchanged (SIGUSR1 to the watchdog, SIGUSR2 to the daemon).
   - Windows:
     1. The shell sends the daemon the authenticated `daemon.halt` IPC, with a 300 ms timeout.
     2. It sets the named event `Local\omnis-<user>-watchdog-halt`.
     3. The watchdog waits on that event, then terminates every descendant of the daemon pid (Toolhelp32 snapshot), leaving the daemon itself running.
     4. If `daemon.halt` was not acknowledged, the shell terminates the daemon's job.
   - Report `KillSwitchReport` the same way on all platforms.
5. **Other host features.**
   - `reveal_export`: macOS `/usr/bin/open -R`; Windows `explorer.exe /select,<path>`; Linux the D-Bus `org.freedesktop.FileManager1.ShowItems`, falling back to `xdg-open` on the folder. Keep the exports-folder confinement checks, now using `Path::is_absolute` and canonical paths.
   - Path checks in `settings.rs` and `voice_io.rs` use `is_absolute` and component checks, not `'/'`. `ref_voice` accepts an absolute `.wav` path on any OS.
   - Watchdog and voice helper discovery use `executable_name`. `HOME` reads go through `omnis-platform`.
   - `permissions.rs` accepts `not_applicable` as a status.
6. **Builds and tests.**
   - `cargo test` passes on macOS with `SDKROOT` set to SDK 26.
   - `cargo check --target x86_64-pc-windows-msvc` passes for `omnis-platform`, the watchdog and the shell. `rustup target add` is allowed. Gate Tauri's Windows-only build bits so the check works; if a Tauri crate cannot be checked cross-target without the MSVC linker, report exactly which one and check the rest.
   - `omnis-platform` and the watchdog build and test inside a Linux container: `rust:1-bookworm`, or the T-403 image plus rustup.
   - For the shell on Linux, install the `libwebkit2gtk-4.1-dev` family in the container and run `cargo test`. If that is not feasible, report the blocker.
   - Rust tests that use shell scripts or `getpgid` become `#[cfg(unix)]`. Add Windows-only unit tests for the job and event logic, with the syscalls behind a trait so they also run on macOS.

## Acceptance
- [ ] `omnis-platform` matches T-403 on the shared contract table (test on both sides).
- [ ] IPC hello sent first, and the token never appears in webview-visible data (test).
- [ ] The Windows kill-switch sequence is unit-tested through the trait.
- [ ] The Windows target compiles: `cargo check` for `omnis-platform`, the watchdog and the shell. Any exception is reported.
- [ ] Linux container: `omnis-platform` and the watchdog tests pass; the shell tests pass or the blocker is reported.
- [ ] macOS `cargo test` green for the shell (currently 50) and the watchdog (7+).
