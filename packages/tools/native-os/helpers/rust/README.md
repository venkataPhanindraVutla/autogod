# `packages/tools/native-os/helpers/rust`

**Responsibility:** the Rust native helpers for Windows and Linux (ADR-0010): one cargo workspace, one binary name, `omnis-native-helper` (`.exe` on Windows), speaking the Swift helper's wire format.

**Owning tasks:** T-410 (workspace, proto crate, Linux helper), T-400 (Windows helper, builds on the proto crate), T-420 (`omnis-voice`).

| Crate | What it is |
|---|---|
| `omnis-helper-proto` | Wire format, dispatcher, fixtures, command runner. No Unix-only code: `cargo check --target x86_64-pc-windows-msvc` passes. |
| `omnis-helper-linux` | The Linux helper: one module per group, D-Bus through `zbus`, CLI tools through the command runner. |
| `omnis-voice` | The local voice helper `omnis-voice-helper` (T-420; a different binary from `omnis-native-helper`): ADR-0009 appendix A over cpal, speech-dispatcher or OneCore for the neutral voice, the speech sidecar for listening and persona voices. See `omnis-voice/README.md`. `docker/linux-voice-test.sh` runs its Linux live suite. |
| `omnis-helper-windows` | The Windows helper (T-400): one module per group over a backend trait, live Win32 and WinRT code in `src/sys` (Windows only, compile-checked here). Methods table and manual check in its README. The binary is built with `--features bin` so it never overwrites the Linux binary in the shared target directory. |

## Wire format (`omnis-helper-proto`)

Exactly the Swift helper's (`../macos-swift/README.md`): one JSON line in, one out.

- Request `{"id":"<string>","method":"<string>","params":{},"dry_run":false}`. Params are strings (a few getters also accept bools and numbers, as the Swift helper does).
- Reply `{"id":"<string or null>","result":ToolResult}` with `ToolResult` = `ok`, `dry_run`, `before`, `after`, `undo_handle` (or null with `undo_unavailable_reason`), and `error {code, explanation}` when not ok. The only codes are `E_UNSUPPORTED`, `E_DENIED`, `E_TIMEOUT`, `E_PARTIAL`.
- Limits: a request line over 1 MiB gets `request is too large` and its bytes are dropped; a reply over 2,000,000 bytes (the TypeScript bridge's cap) is replaced by `response is too large`.
- `helper.capabilities` returns `after.methods`, the sorted list of registered methods. Only registered methods are listed. The server treats an absent method as `E_UNSUPPORTED`.
- `--pty -- <program> <args...>`: the Swift `Pty.swift` framing. fd 1 is the pty output, fd 2 the child's stderr kept separate, fd 3 one line with the child's pid, exit status or 128 + signal (126 setup failed, 127 not found). The child is a session leader with the slave as stdin and stdout and no controlling terminal. It uses `nix::openpty` and `std::process`, not `portable-pty`: `portable-pty` gives the child the slave as stderr as well, which the framing forbids. The Windows helper can use `portable-pty` (ConPTY) and report `{"pty_pid":N}` on stdout per ADR-0010.
- `CommandRunner`: every CLI call is argv only (never a shell), has a timeout and a scrubbed environment (fixed `PATH`, `LC_ALL=C`, and an allow-list of session variables). A secret goes on stdin. `FakeRunner` scripts replies and records calls in tests. A program that daemonizes and keeps the pipes open (`xclip`, `wl-copy`) cannot hang the caller.
- Fixtures: `OMNIS_<GROUP>_FIXTURE=<json file>` replaces live reads, as in Swift. `proto::contract` is a Rust port of the server's reply validation; the Linux tests run every reply through it.

## Linux methods

Grade: **A** a stable API or the tool's own machine interface, **B** works on common setups, depends on the desktop or an installed tool, **C** limited. A method that cannot work on the running system returns `E_UNSUPPORTED` with a reason; nothing is faked. Every mutation reads its state back and reports `E_PARTIAL` when the read-back differs from the request.

| Group | Methods | Backend | Grade |
|---|---|---|---|
| audio | `audio.read_output`, `write_output`, `list_devices`, `set_route`, `read_input_gain`, `write_input_gain` | `wpctl` when it answers, else `pactl` (PulseAudio and pipewire-pulse). `pactl` ids are stable device names; `wpctl` ids are numeric node ids. Monitor sources are not inputs. Volumes above 100 read as 100. | A |
| audio | `audio.apps.list`, `audio.apps.set_volume` (new) | `pactl` sink-inputs: id, name, pid, volume, muted. Set by `id` or `app` name. | A |
| display | `display.brightness.read\|set` builtin | `/sys/class/backlight` read; write through logind `SetBrightness` (no root), `brightnessctl` as fallback; none present: `E_UNSUPPORTED` | A |
| display | `display.brightness.read\|set` external | `ddcutil` (VCP 0x10); a monitor without DDC/CI answers with the fixed DDC phrase the server maps | B |
| display | `display.night_shift.read\|set` | GNOME `gsettings` (`night-light-*`). Range is 1700 to 4700 K; 6500 K and "schedule off while enabled" are `E_UNSUPPORTED`. Not GNOME: `E_UNSUPPORTED`. | B |
| display | `display.mode.read\|set\|revert` | `xrandr` on X11; `wlr-randr` on wlroots; other Wayland: `E_UNSUPPORTED`. Arrangement `mirror` is X11 only; `secondary_only` is `E_UNSUPPORTED`. The 15 s revert timer is the server's; `revert` is a plain set. | B |
| connectivity | `net.wifi.status\|scan\|set_power\|connect\|disconnect` | `nmcli`. The password goes to `nmcli --ask` on stdin, never argv, and nmcli's error text is never forwarded. | A |
| connectivity | `net.bluetooth.status\|scan\|set_power\|connect\|disconnect\|battery` | `bluetoothctl` (paired devices; battery from `info`) | B |
| connectivity | `net.radios.read\|set` | `rfkill -J`; falls back to the Wi-Fi and Bluetooth backends when there is no rfkill state | A |
| connectivity | `input.read\|write` | GNOME `gsettings` (touchpad `natural-scroll`, mouse and touchpad `speed` mapped to 0..3, mouse `double-click`). Key repeat and keyboard backlight: `E_UNSUPPORTED`. | B |
| connectivity | `storage.volumes\|blockers\|eject\|mount` | `lsblk -J` (removable and hotplug volumes), `udisksctl`, and `/proc/*/fd` and `cwd` for blockers. `eject` unmounts and does not power the drive off, so `mount` can undo it. Refuses while a blocker exists. | A |
| power | `power.transition` | logind D-Bus: `Suspend`, `Hibernate`, `Reboot`, `PowerOff`, gated on `CanXxx` and `confirmed`. logind has no force flag; `force` is reported, an inhibitor comes back `E_DENIED`. Timed transitions (`when`) belong to the harness: `E_UNSUPPORTED`. | A |
| power | `power.profile` | `powerprofilesctl`: `power-saver`, `balanced`, `performance` map to `low_power`, `balanced`, `high_performance` | A |
| power | `power.battery` | UPower D-Bus plus `/sys` `cycle_count`. No battery: `E_UNSUPPORTED`. `include_processes`: `E_DENIED` (no unprivileged per-process energy source). | A |
| power | `power.resources` | `/proc` (`stat`, `meminfo`, `diskstats`, per-process ticks) sampled over 250 ms. `gpu_percent` is null. | A |
| apps | `apps.inspect\|launch\|term\|kill` | `.desktop` entries (XDG data dirs), `gio launch` (or `gtk-launch`), `/proc` for running state, `SIGTERM`/`SIGKILL` for processes this user owns; kill never takes pid 0, 1 or the helper | B |
| apps | `windows.list\|inspect\|set_frame\|focus` | X11 only: `wmctrl -lGpx`, `xprop`, `xdotool windowminimize`. Wayland: `E_UNSUPPORTED`. | B |
| utilities | `utilities.clipboard.read\|write` | `wl-paste`/`wl-copy` or `xclip` (text on stdin and stdout, never argv); the KDE password-manager marker hides the text | B |
| utilities | `utilities.notify.post\|list` | `org.freedesktop.Notifications` over the session bus; `list` is what this helper posted | A |
| utilities | `utilities.notify.focus` | GNOME `show-banners` (Do Not Disturb) | B |
| utilities | `utilities.calendar.query\|create\|update\|remove` | none: `E_UNSUPPORTED`, documented. Linux has no system calendar store a helper can reach without choosing an application. | n/a |
| keychain | `keychain.get\|set\|delete\|exists` | Secret Service (`secret-service` crate, DH-encrypted session). The `omnis.` namespace guard runs before any bus call; no process is spawned. | A |
| permissions | `permissions.probe\|require` | all four answer `not_applicable`; `require` lets them through | n/a |
| process (new) | `proc.list` | `/proc`: pid, ppid, name, state, uid, rss, cpu ticks, cmdline; filters `pid`, `ppid`, `name` | A |
| process (new) | `proc.listeners` | `/proc/net/tcp{,6}` with socket inode to pid mapping; filters `port`, `pid` | A |
| process (new) | `proc.kill_tree` | children first, `TERM` by default (`KILL`, `INT`, `HUP`); refuses pid 1, the helper and its parents, and trees not owned by this user | A |
| pty | `--pty -- <program> <args>` | `nix` openpty, see above | A |

Not implemented on Linux, so not advertised: `gui.ax.*`, `gui.vision.*` (T-411 adapters), `vision.*`.

### Environment the server must pass

The TypeScript bridge starts the helper with an empty environment. Linux needs, at least: `HOME`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY` and/or `WAYLAND_DISPLAY`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `XDG_DATA_DIRS`, `XDG_DATA_HOME`. The command runner passes only that allow-list on to the tools.

### Fixtures

| Variable | Shape | Notes |
|---|---|---|
| `OMNIS_PERMISSION_FIXTURE` | `{accessibility, screen_recording, microphone, automation}` states | `not_applicable` also valid |
| `OMNIS_AUDIO_FIXTURE` | the Swift shape, plus optional `apps` | writes change this process's copy only |
| `OMNIS_DISPLAY_FIXTURE` | the Swift shape | in memory |
| `OMNIS_CONNECTIVITY_FIXTURE` | the Swift shape (`wifi`, `bluetooth`, `input`, `volumes`) | read and written, as in Swift; `spawn_log` is not implemented (the fake runner covers it) |
| `OMNIS_POWER_FIXTURE` | the Swift flat shape | transitions never run |
| `OMNIS_APPS_FIXTURE` | the Swift shape | in memory |
| `OMNIS_UTILITIES_FIXTURE` | `pasteboard`, `focus` | calendar items are not served |
| `OMNIS_KEYCHAIN_FIXTURE` | `{"items":[{service,account,secret}]}` | rewritten atomically, as in Swift |

## Build and test

```sh
# macOS or Linux, from this directory (macOS needs SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk)
cargo test --workspace                 # unit, binary and framing tests; the live suite skips itself

# the proto crate must stay Windows-clean (T-400 builds on it)
rustup target add x86_64-pc-windows-msvc
cargo check -p omnis-helper-proto --target x86_64-pc-windows-msvc

# Linux container: builds the image, runs the workspace tests, then the live suite
docker/linux-helper-test.sh            # from the repo root; OMNIS_LINUX_LIVE=0 skips the live suite
```

`docker/linux-helper-test.sh` builds `docker/linux-helper-test.Dockerfile` (rust, PulseAudio, dbus, gnome-keyring, Xvfb, openbox, xclip, wmctrl), mounts only this workspace and `docker/` read-only, and runs the live suite as an unprivileged user inside `dbus-run-session`: a PulseAudio null sink and source, an unlocked keyring, Xvfb with openbox, `/proc`. The live suite (`tests/live.rs`, gated by `OMNIS_LINUX_LIVE=1`) drives the real binary against those. A container has no systemd, NetworkManager, battery or notification daemon, so the live suite asserts those paths report `E_UNSUPPORTED` instead of faking a result.

## The Windows helper (T-400)

Done: see `omnis-helper-windows/README.md`. Check it with `cargo check -p omnis-helper-windows --target x86_64-pc-windows-msvc --all-targets --features bin`. What follows is the pattern it follows.

Add `omnis-helper-windows` to the workspace members, depend on `omnis-helper-proto`, build the dispatcher with `Dispatcher::register`, and call `omnis_helper_proto::serve`. Group modules in the Linux crate (a backend trait, a fixture backend, a live backend, the shared read-write-read-back flow in `common::change`) are the pattern to follow.
