# `omnis-helper-windows`

**Responsibility:** `omnis-native-helper.exe` for Windows (ADR-0010, T-400): the Swift helper's wire format (`omnis-helper-proto`) over Win32 and WinRT, through the `windows` crate. Windows is compile-checked here, never run; the real run is the manual check at the end of this file.

## Layout

- `src/<group>.rs`: the group's methods, its backend trait, validation, read-back, error mapping and `before`/`after` shapes, plus its fixture (`OMNIS_<GROUP>_FIXTURE`). No OS calls. Tested on any host.
- `src/host.rs`: the traits for what the groups reach (credentials, privacy consent, processes, power) and `Host`, which holds one backend per group.
- `src/winapps.rs`: the live `AppsBackend` over two traits (`Shell`, `ProcessApi`), so its matching and ownership rules are tested with fakes.
- `src/netlogic.rs`: the temporary WLAN profile and the Native Wifi to wire-vocabulary mappings.
- `src/sys/*.rs`: the live Windows code, `#[cfg(windows)]` only, deliberately thin.
- `src/unavailable.rs`: the backends of a host that is not Windows (every live read answers `E_UNSUPPORTED`). This is what lets fixtures and the wire loop be tested on macOS and Linux.
- `src/search.rs`, `src/envuser.rs`, `src/screen.rs`, `src/media.rs` (T-401): one group each, with its own backend trait, validation, read-back and shapes; the live code is `src/sys/{search,envuser,screen,media}.rs`. `src/extras.rs` holds these backends (and the "not Windows" ones) apart from `Host`, and `build_dispatcher_with` takes them, so a group is added without changing `Host`.
- `src/pty.rs`: `--pty` argument parsing and the first-line framing everywhere; the ConPTY bridge on Windows.

## Build

```sh
rustup target add x86_64-pc-windows-msvc
cargo check -p omnis-helper-windows --target x86_64-pc-windows-msvc --all-targets --features bin
cargo build --release -p omnis-helper-windows --features bin --target x86_64-pc-windows-msvc   # on Windows
cargo test -p omnis-helper-windows                                                              # any host
```

The binary is `omnis-native-helper(.exe)`, the Linux helper's name, and both crates share one workspace target directory. So the binary is built on request (`--features bin`): a plain host `cargo build` or `cargo test --workspace` never writes a second `omnis-native-helper` over the Linux one. The wire loop is tested in-process (`tests/binary.rs`).

## Methods

Grade: **A** a documented API, **B** works on common setups or depends on hardware or an undocumented interface, **C** limited. A method that cannot work returns `E_UNSUPPORTED` with a reason; nothing is faked. Mutations read the state back and report `E_PARTIAL` when it differs. `helper.capabilities` lists exactly what is registered.

| Group | Methods | Windows backend | Status |
|---|---|---|---|
| audio | `audio.read_output`, `write_output` | Core Audio `IAudioEndpointVolume` on the default render endpoint. A read-back within 1 percent counts (endpoints quantise). | A, compile-checked |
| audio | `audio.list_devices` | `IMMDeviceEnumerator` active endpoints, ids are endpoint ids | A, compile-checked |
| audio | `audio.set_route` | `IPolicyConfig::SetDefaultEndpoint` for the console, multimedia and communications roles. Undocumented; if the class is missing, `E_UNSUPPORTED`. | B, compile-checked |
| audio | `audio.read_input_gain`, `write_input_gain` | `IAudioEndpointVolume` on the default capture endpoint, or the named one | A, compile-checked |
| audio | `audio.apps.list`, `audio.apps.set_volume` | WASAPI sessions (`IAudioSessionManager2`, `ISimpleAudioVolume`) on the default render endpoint; id is the session instance id, name the process image. No mute (the server maps single-app mute to `E_UNSUPPORTED`). | A, compile-checked |
| display | `display.brightness.read\|set` builtin | WMI `WmiMonitorBrightness` and `WmiMonitorBrightnessMethods.WmiSetBrightness`. A write more than 10 points from the read-back is `E_PARTIAL`. | A for laptops, compile-checked |
| display | `display.brightness.read\|set` external | DDC/CI `GetMonitorBrightness` and `SetMonitorBrightness`; `display_id` is the 1-based index among external outputs. Failure uses the fixed DDC phrase the server maps. | B, compile-checked |
| display | `display.night_shift.read\|set` | none: `E_UNSUPPORTED` (no public API) | n/a |
| display | `display.mode.read\|set\|revert` | `EnumDisplaySettingsExW`, `ChangeDisplaySettingsExW` (tested with `CDS_TEST`, then applied without saving), arrangement through `QueryDisplayConfig` and `SetDisplayConfig`. The 15 s revert timer is the server's; `revert` is a plain set. Internal and external outputs are told apart by `DISPLAYCONFIG_OUTPUT_TECHNOLOGY`. | A, compile-checked |
| connectivity | `net.wifi.status\|scan\|set_power\|connect\|disconnect` | Native Wifi (`WlanScan`, `WlanGetAvailableNetworkList`, `WlanConnect` with a temporary profile, `WlanDisconnect`); IP, gateway and mask from `GetAdaptersAddresses`; power through `Windows.Devices.Radios`. The key lives only in the in-memory profile string, overwritten after the call. WEP and enterprise networks are `E_UNSUPPORTED`. | A, compile-checked |
| connectivity | `net.bluetooth.status\|scan\|set_power` | `Windows.Devices.Radios` for power; paired devices and their connected state from `Windows.Devices.Bluetooth`. `battery_percent` is null. | B, compile-checked |
| connectivity | `net.bluetooth.connect\|disconnect\|battery` | none: `E_UNSUPPORTED` (no public API to connect a paired device or read its battery) | n/a |
| connectivity | `net.radios.read\|set` | Wi-Fi and Bluetooth radios (airplane mode is both off) | A, compile-checked |
| connectivity | `storage.volumes\|blockers\|eject` | removable and USB volumes (`GetDriveTypeW`, `IOCTL_STORAGE_QUERY_PROPERTY`); label is the volume label, or `Drive X` when it is not a valid wire label. Blockers: Restart Manager over up to 400 files found under the drive. Eject: `FSCTL_LOCK_VOLUME`, `FSCTL_DISMOUNT_VOLUME`, then `CM_Request_Device_EjectW` on the disk's parent device. Refuses while a blocker exists. | B, compile-checked |
| connectivity | `storage.mount` | none: `E_UNSUPPORTED` (Windows cannot remount an ejected volume) | n/a |
| connectivity | `input.*` | not advertised | n/a |
| power | `power.transition` | `SetSuspendState` (sleep, hibernate; gated on `IsPwrSuspendAllowed`, `IsPwrHibernateAllowed`), `InitiateShutdownW` (restart, shutdown; `force` sets the force flags); `SeShutdownPrivilege` is enabled first. `when`: `E_UNSUPPORTED`. | A, compile-checked |
| power | `power.profile` | `PowerGetActiveScheme`, `PowerSetActiveScheme` for Power saver, Balanced, High performance. A custom plan is `E_UNSUPPORTED`. The Windows 11 "power mode" slider (overlay schemes) is not used. | B, compile-checked |
| power | `power.battery` | `GetSystemPowerStatus`; `health` is `unknown`, `cycles` null; minutes remaining only on battery; `include_processes`: `E_DENIED` | A, compile-checked |
| power | `power.resources` | per-core times (`NtQuerySystemInformation`), `GlobalMemoryStatusEx` and `GetPerformanceInfo`, `IOCTL_DISK_PERFORMANCE` per fixed volume, per-process times from Toolhelp and `GetProcessTimes`, sampled over 250 ms. `gpu_percent` is null. | B, compile-checked |
| apps | `apps.inspect\|launch\|term\|kill` | the `shell:AppsFolder` listing (desktop and Store apps), `ShellExecuteExW` on `shell:AppsFolder\<id>`, process table by image name; `term` posts `WM_CLOSE` to the app's windows; `kill` is `TerminateProcess`, refused unless every process of the app is owned by this user and never the helper itself. `bundle_id` matches the start of an AppUserModelID. Running state of a Store app is seen only when the process image name equals the display name. | B, compile-checked |
| apps | `windows.list\|inspect\|set_frame\|focus` | `EnumWindows` (visible, titled, not cloaked, not tool windows), visible frame from `DWMWA_EXTENDED_FRAME_BOUNDS`, `SetWindowPos`, `ShowWindow`, `SetForegroundWindow` with a brief input-queue attach. `fullscreen` is "covers its monitor". | B, compile-checked |
| apps | Spaces | no helper method exists in the contract. `IVirtualDesktopManager` cannot list, create, delete, name or switch desktops, so nothing is exposed. | n/a |
| utilities | `utilities.clipboard.read\|write` | Win32 clipboard, `CF_UNICODETEXT`; a copy carrying `ExcludeClipboardContentFromMonitorProcessing` is concealed and not read out | A, compile-checked |
| utilities | `utilities.notify.post\|list` | WinRT `ToastNotificationManager` under the AppUserModelID `Omnis.NativeHelper`, registered per user in `HKCU\Software\Classes\AppUserModelId`; `list` is what this helper posted | B, compile-checked |
| utilities | `utilities.notify.focus` | none: `E_UNSUPPORTED` (Focus Assist has no public API) | n/a |
| utilities | `utilities.calendar.*` | none: `E_UNSUPPORTED` | n/a |
| keychain | `keychain.get\|set\|delete\|exists` | Credential Manager (`CredReadW`, `CredWriteW`, `CredDeleteW`), generic credentials, target `<service>:<account>`, persisted locally. The `omnis.` namespace guard runs before any call. A secret over 2560 bytes (Windows' limit) is refused. | A, compile-checked |
| permissions | `permissions.probe\|require` | accessibility, screen recording, automation: `not_applicable`. Microphone: the `CapabilityAccessManager` consent store (`Deny` in either hive is denied, `Allow` in the user hive is granted, else not determined). | A, compile-checked |
| registry | `registry.set_user_key` | `RegCreateKeyExW` and `RegSetValueExW` on HKEY_CURRENT_USER, default value only. Restricted to exactly `Software\Google\Chrome\NativeMessagingHosts\com.omnis.bridge` and `Software\Microsoft\Edge\NativeMessagingHosts\com.omnis.bridge` (case-sensitive), with `value` an absolute drive path ending in `com.omnis.bridge.json` (no UNC, `..`, quotes, stream colons). Reads the value back (`E_PARTIAL` if it differs). Any other key or value is `E_DENIED` before the registry is touched. | A, compile-checked |
| apps | `apps.open_url` | `ShellExecuteExW` (verb `open`) on a `zoommtg://`, `msteams://` or `https://` URL: printable ASCII, at most 2048 bytes, an authority without credentials. Never echoes the URL (a meeting link can carry a passcode). Other schemes are `E_DENIED`. | A, compile-checked |
| process | `proc.list` | Toolhelp snapshot plus per-process times, memory, image path and ownership; `uid` is null, `state` is `R`, `cmdline` is the image path, `cpu_ticks` is in 1/100 s, and `owned` says whether the process runs under this user's account (the ownership test the dev tools use in place of a uid) | A, compile-checked |
| process | `proc.listeners` | `GetExtendedTcpTable` (IPv4 and IPv6 listeners) with the owner's image name | A, compile-checked |
| process | `proc.kill_tree` | children first through `TerminateProcess`; refuses pids 0 to 4, the helper and its parents, and a tree with any process not owned by this user. `TERM` and `KILL` both end the process; `INT` and `HUP` are `E_UNSUPPORTED`. | A, compile-checked |
| search | `search.query` (T-401) | `Windows.Storage.Search` deep file query over the indexer (`OnlyUseIndexer`), filtered by AQS for extension and size. Replies `files` (paths only) and `truncated`; the caller stats and filters. A folder outside the index answers empty. | B, compile-checked |
| env | `env.user.read\|write` (T-401) | `HKCU\Environment`, `REG_SZ` and `REG_EXPAND_SZ` only (other types are `other`, never overwritten). A write reads back (`E_PARTIAL` on mismatch), then broadcasts `WM_SETTINGCHANGE`. The reply never echoes a written value. No backup here: `dev.env.set` journals the previous value. | A, compile-checked |
| screen | `screen.capture` (T-401) | GDI `BitBlt` (`CAPTUREBLT`) for the desktop or a region, `PrintWindow(PW_RENDERFULLCONTENT)` for a window handle from `windows.list`, WinRT `BitmapEncoder` for the PNG, `CF_DIB` for the clipboard. Per-monitor DPI aware. Not Windows.Graphics.Capture: no capture border and no D3D device, but DRM video is black. A minimised window is refused. | B, compile-checked |
| media | `smtc.state\|smtc.control` (T-401) | System Media Transport Controls sessions (`GlobalSystemMediaTransportControlsSessionManager`): play, pause, next, previous, seek; state, position (extrapolated while playing), title, artist. An app is named by a substring of its AppUserModelID. No volume (SMTC has none). | B, compile-checked |
| pty | `--pty -- <program> <args...>` | `portable-pty` (ConPTY). stdout line 1 is `{"pty_pid":N}`, then the terminal output (stderr is merged by ConPTY); exit code is the child's, 126 when set-up fails, 127 when the program is not found. | A, compile-checked |

Not implemented, so not advertised: `gui.ax.*`, `gui.vision.*`, `vision.*` (no Windows adapter in T-401: UI automation and background removal stay `E_UNSUPPORTED`).

## Fixtures

Same switches as the Linux helper: `OMNIS_AUDIO_FIXTURE`, `OMNIS_DISPLAY_FIXTURE`, `OMNIS_CONNECTIVITY_FIXTURE`, `OMNIS_POWER_FIXTURE`, `OMNIS_APPS_FIXTURE`, `OMNIS_UTILITIES_FIXTURE`, `OMNIS_KEYCHAIN_FIXTURE`, `OMNIS_PERMISSION_FIXTURE`, with the Swift shapes. `process` has none.

## Environment

The server starts the helper with `baseEnv()` (`SystemRoot`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `PATHEXT`, `ComSpec`). The helper reads nothing else, and it spawns no process except the `--pty` child.

## No secret in argv

No module outside `pty.rs` can spawn a process (`tests/groups.rs` scans the sources). A Wi-Fi key goes into a temporary WLAN profile passed to `WlanConnect`; a credential goes to `CredWriteW`; clipboard text goes through `GlobalAlloc` memory.

## Manual Windows check (final live pass)

Run on a Windows 11 machine with a laptop panel, Wi-Fi, Bluetooth, a USB stick, and a second monitor if available. Build with `--features bin`, set `OMNIS_NATIVE_HELPER`, and drive each method through the Omnis tools or by piping JSON lines into the exe. Record the results in `tasks/reports/final-live.md`.

1. `helper.capabilities` lists the methods in the table above and nothing else.
2. audio: read, set 30 then 60 percent, mute and unmute; list devices; switch the default output to another device and back (`IPolicyConfig`); read and set input gain; play audio in two apps, list sessions, set one to 20 percent.
3. display: brightness read and set on the panel, and on an external monitor with DDC/CI; mode set to a smaller mode then revert; rotate 90 and back; mirror and extend; confirm night light says `E_UNSUPPORTED`.
4. connectivity: Wi-Fi status, scan, connect to a WPA2 network with a key (confirm no profile remains in `netsh wlan show profiles`), disconnect, power off and on; Bluetooth power and the paired-device list; airplane mode through `net.radios.set`; eject a USB stick with an open file (expect `E_DENIED` and the holder's name) and again with none.
5. power: battery on AC and on battery; resources; profile read and switch (needs the three built-in plans); a confirmed sleep, then hibernate if enabled; restart and shutdown last.
6. apps: launch Notepad and Calculator (Store), inspect, list windows, move and resize one, minimise and restore, focus another, `term` Notepad with unsaved text (it must ask to save), `kill`.
7. utilities: clipboard write and read; copy from a password manager and confirm the read is concealed; post a toast and confirm it shows; calendar and Do Not Disturb say `E_UNSUPPORTED`.
8. keychain: set, get, exists, delete under `omnis.test`; confirm the entry in Credential Manager; a foreign service name is `E_DENIED`.
9. permissions: toggle the microphone switch in Settings and confirm the probe follows.
10. process: `proc.list`, `proc.listeners` with a dev server running, `proc.kill_tree` on that server (and a refusal on `svchost.exe`).
11. pty: `omnis-native-helper.exe --pty -- bash.exe -c "echo hi"` prints `{"pty_pid":N}` first, then `hi`, and exits 0; a missing program exits 127.
12. registry and open_url (T-402): `registry.set_user_key` with the Chrome key and a manifest path reads back and shows in `regedit`; a `Run` key or a path to `cmd.exe` is `E_DENIED`. `apps.open_url` opens a Zoom, a Teams and an https link; `file:` and `ms-settings:` are `E_DENIED`.
13. search (T-401): `search.query` with `root` your Documents folder and `extension` `md` returns indexed files and `truncated: false`; a folder outside the index (a fresh `C:\\scratch`) returns `[]`; stop the `WSearch` service and expect `E_UNSUPPORTED` naming Windows Search.
14. env (T-401): `env.user.write` `FOO=bar`, open a new terminal and see `FOO`; `env.user.read` `Path` shows the expandable value; delete `FOO`; confirm a `dword` value you add by hand is `other` and a write over it is `E_UNSUPPORTED`.
15. screen (T-401): `screen.capture` full to a `.png` in a temp folder (open it: all monitors), a region, a window handle from `windows.list` (also while another window covers it), a minimised window (`E_UNSUPPORTED`), the clipboard (paste into Paint); on a 150 percent display scaling the pixels are not blurred or cut.
16. media (T-401): with Spotify (or Media Player) playing, `smtc.state` shows title and a moving position; `pause`, `play`, `seek` 30, `next` each take effect; with no player running the reply says no media session is running.
