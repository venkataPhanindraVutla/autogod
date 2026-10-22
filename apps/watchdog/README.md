# `apps/watchdog`

**Responsibility:** Separate Rust kill-switch process: kill hotkey, process reaper, heartbeat, input-lock release.

**Owning tasks:** T-012

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Run

```bash
cargo run --manifest-path apps/watchdog/Cargo.toml -- \
  --pgid <tool-process-group> \
  --heartbeat /tmp/omnis-heartbeat \
  --lock /tmp/omnis-input.lock
```

The chord is Ctrl+Opt+Shift+. (`ctrl+alt+shift+period`). Registering it needs an interactive session. `cargo test` calls `Watchdog::on_hotkey` directly, which is the function the hook invokes, and does not grab the chord.

## Files

| Path | Meaning |
|---|---|
| `--heartbeat` | One line, unix epoch milliseconds. Missing means the harness has not started. Older than 3s (or `--timeout-ms`) means the harness is hung. Unparseable means we cannot prove it is alive. |
| `--lock` | Present while GUI automation holds the pointer. Halt deletes it. |
| `--pgid` | Tool process group. `0` and `1` are refused. |

A `SIGUSR1` to the watchdog halts exactly like the hotkey (the Tauri shell forwards its kill chord this way).

## Windows (ADR-0010)

- `--pgid` is the daemon's **pid**. Halt terminates every descendant of that pid (Toolhelp32 snapshot) and leaves the daemon running. Pids 0 to 4 are refused.
- The shell's kill chord arrives as the named event `Local\omnis-<user>-watchdog-halt` (`omnis_platform::watchdog_event_name()`), not as a signal. After an event or hotkey halt the watchdog keeps watching; a hang halt exits so the shell restarts the pair.
- The descendant walk and the termination go through the `ProcessTable` trait, so the logic is unit-tested on every host. The real calls are in `src/win.rs`.

Halt prints `reason` and `lock_released` only. It does not print file bodies.

## Tests

`cargo test --manifest-path apps/watchdog/Cargo.toml`

Manual check: run the binary against a `sleep` process group and press Ctrl+Opt+Shift+.. The group should die within a second and the lock file should disappear.
