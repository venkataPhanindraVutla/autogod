# T-400 Windows helper (Rust)

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave B) |
| Depends on | ADR-0010, T-410 (`omnis-helper-proto`) |
| Target path | `packages/tools/native-os/helpers/rust/omnis-helper-windows`; remove the placeholder `helpers/windows-dotnet` |
| Size | L |

## Goal
`omnis-native-helper.exe` implements the helper methods on Windows through Win32 and WinRT, behind the same wire format. It is compile-checked and unit-tested here; a real Windows run happens in the final live pass.

## Requirements
0. **Workspace.** Add the crate to the existing workspace at `packages/tools/native-os/helpers/rust` (from T-410), and reuse `omnis-helper-proto`: dispatcher, `ToolResult`, fixtures, `CommandRunner`. The Linux helper is the reference for structure and for fake-runner tests. On Linux, `--pty` uses `nix` openpty because `portable-pty` merges stderr. On Windows, ConPTY through `portable-pty` is right, with the `{"pty_pid":N}` first line.
1. Use the `windows` crate. Every OS call sits behind a trait per group, so the logic (read-back, clamping, error mapping, `before`/`after` shapes) is unit-tested on macOS with fakes.
2. Methods (same names as the Swift and Linux helpers):

| Group | Windows backend |
|---|---|
| audio | Core Audio `IAudioEndpointVolume` for output volume and mute. Device list via `IMMDeviceEnumerator`. Default route via `IPolicyConfig`; it is undocumented, so check that it exists and return `E_UNSUPPORTED` if it does not. Input gain. Per-app volume via WASAPI sessions (`audio.apps.list`, `audio.apps.set_volume`). |
| display | Brightness through the WMI `WmiMonitorBrightnessMethods` (laptop panel) or `SetMonitorBrightness` (DDC/CI). Night light: `E_UNSUPPORTED` (no public API). Mode via `ChangeDisplaySettingsExW`, with the revert timer. |
| connectivity | Wi-Fi via the Native Wifi API (`WlanScan`, `WlanConnect` with a temporary profile; the key comes in as an already-resolved param, never in argv). Bluetooth radio and airplane mode via `Windows.Devices.Radios`. Storage eject via `CM_Request_Device_Eject`, with blockers via the Restart Manager. |
| power | `SetSuspendState`, `InitiateShutdownW`, power schemes via `PowerSetActiveScheme`, battery via `GetSystemPowerStatus`, resources via PDH/sysinfo. |
| apps | Launch via `ShellExecuteExW` and AppUserModelID for Store apps. Term via `WM_CLOSE`, kill via `TerminateProcess`, with an ownership check. Windows: `EnumWindows`, `SetWindowPos`, `SetForegroundWindow`. Spaces via the virtual-desktop COM interfaces, only where the public `IVirtualDesktopManager` suffices; otherwise `E_UNSUPPORTED`. |
| utilities | Clipboard (Win32), toast notifications (WinRT `ToastNotificationManager`), calendar: `E_UNSUPPORTED`. |
| keychain | Credential Manager (`CredReadW`, `CredWriteW`, `CredDeleteW`), generic credentials under `omnis.<name>`. |
| permissions | All four answer `not_applicable`, except microphone, which reads the privacy setting `CapabilityAccessManager` consent store. |
| process | `proc.list`, `proc.listeners` (`GetExtendedTcpTable`), `proc.kill_tree` (Toolhelp). |
| pty | `--pty -- <program> <args…>` through `portable-pty` (ConPTY). The pid is the first stdout line, `{"pty_pid":N}`. |

3. `cargo check --target x86_64-pc-windows-msvc` passes. Unit tests run on macOS with fakes. A `README.md` has the methods table and the manual Windows check, which goes into the final live pass.

## Acceptance
- [ ] The Windows target compiles cleanly; every method has fake-backed unit tests on the host.
- [ ] No secret in argv (test).
- [ ] The README's manual Windows check is listed in `tasks/TODO.md` §3.
