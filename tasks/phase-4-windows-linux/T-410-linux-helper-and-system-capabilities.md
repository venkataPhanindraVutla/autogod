# T-410 Rust helper workspace and Linux helper

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave A) |
| Depends on | ADR-0010, T-100 (wire format) |
| Target path | `packages/tools/native-os/helpers/rust/` (new cargo workspace: `omnis-helper-proto`, `omnis-helper-linux`); remove the placeholder `helpers/linux` |
| Size | L |
| Parallel with | T-403, T-404 (no TypeScript changes in this task; T-405 wires the server) |

## Goal
A Rust binary, `omnis-native-helper`, speaks the Swift helper's wire format and implements the system methods on Linux. Its tests run in a Linux container. The proto crate is ready for the Windows helper (T-400).

## Requirements
1. **`omnis-helper-proto`.**
   - **Wire format:** exactly as in `packages/tools/native-os/helpers/macos-swift/README.md`: request and reply lines, `ToolResult` (`ok`, `dry_run`, `before`, `after`, `undo_handle`, `undo_unavailable_reason`, `error {code, explanation}`), string params, and only the four error codes.
   - **Dispatch:** a dispatcher with method registration, so `helper.capabilities` lists the registered methods.
   - **Fixtures:** `OMNIS_<GROUP>_FIXTURE`, read from a file to replace live reads in tests, matching the Swift helper's fixture behaviour.
   - **Commands:** a `CommandRunner` trait wraps every CLI call: argv only, never a shell, with a timeout and a scrubbed env. Tests replace it with a scripted fake.
   - **Parity tests:** a test-only harness runs the same JSON request and response cases as the TypeScript bridge tests (`native-os/server/src/bridge.test.ts`): framing, the 2 MB cap and unknown methods.
2. **Linux methods.** Same names as the Swift helper, listed in the ADR-0010 survey; read `packages/tools/native-os/server/src/groups/*.ts` for the exact params and `before`/`after` shapes. Anything not reliably possible returns `E_UNSUPPORTED` with a reason, and every mutation reads the state back.

   | Group | Methods and Linux backend |
   |---|---|
   | audio | `wpctl`, falling back to `pactl`. Output volume and mute, devices and route, input gain. Per-app volume via sink-inputs as new methods `audio.apps.list` and `audio.apps.set_volume` (grade A on Linux). |
   | display | Brightness through `/sys/class/backlight` (via logind `SetBrightness` over D-Bus, so no root) or `brightnessctl`; external monitors via `ddcutil`. Night light via GNOME `gsettings`, else `E_UNSUPPORTED`. Mode via `xrandr` on X11 or `wlr-randr` on wlroots, else `E_UNSUPPORTED`; keep the revert-timer contract. |
   | connectivity | Wi-Fi through `nmcli`; passwords arrive only as an already-resolved param, never in argv (use `nmcli --ask` over stdin, or the NetworkManager D-Bus API). Bluetooth through `bluetoothctl`, radios through `rfkill`, storage through `udisksctl`, with blockers from `/proc/*/fd`. Input through `gsettings` (GNOME) or `E_UNSUPPORTED`. |
   | power | logind D-Bus for `Suspend`, `PowerOff` and `Reboot`; `powerprofilesctl`; UPower D-Bus for the battery; `/proc` for resources. |
   | apps | Launch through `.desktop` files (`gio launch` / `gtk-launch`). Term and kill by signal, with ownership checks. Windows through `wmctrl` on X11, else `E_UNSUPPORTED`. |
   | utilities | Clipboard through `wl-copy`/`wl-paste` or `xclip`. Notify through `org.freedesktop.Notifications`. Calendar returns `E_UNSUPPORTED` (documented). |
   | keychain | Secret Service (`oo7` or `secret-service` crate), with the `omnis.` namespace guard. |
   | permissions | `permissions.probe` answers `not_applicable` for all four. |
   | process | `proc.list`; `proc.listeners` (from `/proc/net/tcp*` with inode-to-pid mapping); `proc.kill_tree`. |
   | pty | `--pty -- <program> <args…>` via `portable-pty`, reporting the pid on fd 3 like the Swift helper. Same output framing as the Swift `Pty.swift`: read it and match it. |
3. **Container tests.**
   - `docker/linux-helper-test.sh` builds and runs `cargo test` for the workspace in `rust:1-bookworm`.
   - Where feasible, add a live-in-container suite gated by `OMNIS_LINUX_LIVE=1`:
     - a PulseAudio null sink for the audio methods;
     - a session `dbus-daemon` with `gnome-keyring` unlocked for keychain;
     - `/proc` for the process methods.
   - Unit tests with the fake runner cover every method, including failure paths and `E_UNSUPPORTED` reasons.
4. `cargo check --target x86_64-pc-windows-msvc` must still pass for `omnis-helper-proto`, so T-400 can build on it.

## Acceptance
- [ ] The proto crate passes the same framing cases as the TypeScript bridge tests.
- [ ] Every Linux method is covered by fake-runner tests; mutations read back their state.
- [ ] No secret in argv: a test for Wi-Fi join and keychain set asserts this.
- [ ] `docker/linux-helper-test.sh` green (paste the summary); the live-in-container suite is green or each blocker is reported.
- [ ] README: methods table with backend and grade, build and test commands.
