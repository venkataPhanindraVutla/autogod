# `packages/tools/native-os/server`

**Responsibility:** MCP server exposing OS capabilities. Calls the platform helper binary.

**Owning tasks:** T-100 (module layout and the macOS helper bridge), T-101, T-102, T-103, T-104, T-105, T-130

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/native-os`. No npm dependencies yet, so `pnpm install --frozen-lockfile` stays valid. Importing `@omnis/capability-spec` or `@omnis/shared` needs those `workspace:*` links in this `package.json` and a lockfile regeneration by the integrator.

T-100 added the group files and `registerNativeOs`. Each group fills only its own file under `src/groups/`, and its `register` adds that group's tools. The registry test checks wiring, unique ids, and per-group id prefixes rather than an empty registry.

T-101 audio lives in `src/groups/audio.ts`.

T-102 display lives in `src/groups/display.ts`. `register` adds the three tier-1 capabilities: `native.display.set_brightness` (T0, T4), `native.display.night_shift` (T0, T4), and `native.display.set_mode` (T0). Brightness is read before it is written. An external monitor the bridge reports as DDC returns `E_UNSUPPORTED`. An unconfirmed mode change reverts after 15 seconds. `spaces: true` returns `E_UNSUPPORTED` with the ADR-0001 virtual-desktop explanation. Tests fake the bridge and do not change the real display, Spaces, or brightness.

T-105 fills `groups/apps.ts` (launch, SIGTERM, SIGKILL, tile, focus, and the virtual-desktop limitation). `bindAppsBridge` attaches a helper session; until that helper implements the app methods, those calls return `E_UNSUPPORTED`. Virtual desktops do not call the helper.

`spawnHelper` (`src/bridge.ts`) speaks the macOS helper's newline JSON protocol. Stderr is discarded. The parent environment is not passed through; tests set `OMNIS_PERMISSION_FIXTURE`.

## Audio (T-101)

| id | tier | rungs | What it does |
|---|---|---|---|
| `native.audio.set_volume` | 1 | T0 | Set, step, mute, unmute, or toggle the output. Read, then write, then read back. |
| `native.audio.app_volume` | 1 | T2 | Always `E_UNSUPPORTED`. ADR-0001: no public per-app API, and no scripting path is invented. |
| `native.audio.set_route` | 1 | T0 | List devices or switch the default input or output. |
| `native.audio.set_input_gain` | 1 | T0, T4 | Set mic gain and require the second read to match. Noise suppression is `E_UNSUPPORTED` and does not write. |

Every mutation supports `dry_run`, returns `before` and `after`, and issues an `undo_handle` when the previous state can be restored. No argument changes the declared tier. None of these capabilities is tier 3.

The helper is the OS boundary. `OMNIS_MACOS_HELPER` is the binary path, read on the call. When it is unset, the call returns `E_UNSUPPORTED` and does not open a device. Tests pass a fake port and do not change system audio. Params values are strings.

Integrator dispatch lines for `Bridge.swift` (this task does not edit that table):

```swift
case "audio.read_output":
  return audioReadOutput(params: params, dryRun: dryRun)
case "audio.write_output":
  return audioWriteOutput(params: params, dryRun: dryRun)
case "audio.list_devices":
  return audioListDevices(params: params, dryRun: dryRun)
case "audio.set_route":
  return audioSetRoute(params: params, dryRun: dryRun)
case "audio.read_input_gain":
  return audioReadInputGain(params: params, dryRun: dryRun)
case "audio.write_input_gain":
  return audioWriteInputGain(params: params, dryRun: dryRun)
```

`audio.read_output` `after` is `{volume, muted}`. `audio.list_devices` `after` is `{inputs, outputs, input_id, output_id}`. `audio.read_input_gain` `after` is `{gain, device_id}`. A failed write must leave the device unchanged.

## Connectivity (T-103)

`register` adds `native.net.wifi` (T0), `native.net.bluetooth` (T0, T4), `native.net.hotspot` (T4), `native.net.airplane` (T0), `native.input.tune` (T0, T4), and `native.storage.eject` (T0). Each is tier 1 with `dry_run` and an idempotency key. No closed-set escalation trigger applies, and an argument cannot lower the tier.

Wi-Fi connect accepts only `{{cred:name}}`. The broker resolves it into the helper request. A raw password is `E_DENIED` and is not copied into the result, the error, or the log. Airplane mode turns Wi-Fi and Bluetooth off and restores the radios captured before the first on. A second on does not replace that snapshot. Cellular is `absent`. Eject lists blocking processes as pid and name and does not eject while any remain. Keyboard backlight without a public API returns `E_UNSUPPORTED` and does not write the other input settings. Hotspot always returns `E_UNSUPPORTED`: `Hotspot setup (UC-SYS-010): System Settings via GUI, grade C.`

The default session does not spawn. Tests inject a fake session. This package still has no npm dependency on `@omnis/capability-spec` or `@omnis/shared`.

## Apps, windows and utilities live helper (T-106 lane L3)

`apps.ts` and `utilities.ts` default to one long-lived helper session when `OMNIS_MACOS_HELPER` is set (`OMNIS_APPS_FIXTURE` / `OMNIS_UTILITIES_FIXTURE` are forwarded when present). Unset keeps `E_UNSUPPORTED` with "the helper does not implement that method". Swift: `helpers/macos-swift/Sources/Apps.swift` (`appsDispatch`) and `Utilities.swift` (`utilitiesDispatch`, which uses `ObjCBridge`, `helperRunCommand` and `readFileBytes` from Apps.swift). Both return nil for methods they do not own.

Integrator hook, in the `default:` branch of `Bridge.swift` `dispatch`, before the E_UNSUPPORTED return:

```swift
if let owned = appsDispatch(method: method, params: params, dryRun: dryRun) { return owned }
if let owned = utilitiesDispatch(method: method, params: params, dryRun: dryRun) { return owned }
```

Build with `Sources/JSON.swift Permissions.swift Bridge.swift Apps.swift Utilities.swift Main.swift`. No framework is linked: the toolchain here cannot import Foundation, AppKit, EventKit or ApplicationServices, so each is `dlopen`ed and called through the Objective-C runtime or its C entry points (AppKit, EventKit, ApplicationServices, CoreFoundation at runtime).

| Method | Mechanism | Risk |
|---|---|---|
| `apps.inspect/launch/term/kill` | NSWorkspace, NSRunningApplication (`terminate`, `forceTerminate`), `/usr/bin/open` | kill never signals pid 0/1, this process, or a process NSWorkspace does not list as an application (`E_DENIED`); the tier-3 gate stays in TypeScript |
| `windows.inspect/list/set_frame/focus` | AXUIElement (needs Accessibility, else `E_DENIED`) | private `_AXUIElementGetWindow` gives window ids `pid:windowNumber`; if absent, `E_UNSUPPORTED`. "Maximized" is true only while a window still has the frame this helper set |
| `utilities.calendar.*` | EventKit, status read first, request only when not determined | EventKit cannot add attendees, so `recipients` is `E_UNSUPPORTED`; reminders report their due date as `start` |
| `utilities.clipboard.*` | NSPasteboard | ConcealedType, TransientType, AutoGeneratedType: reported concealed, text never read |
| `utilities.notify.post` | `osascript display notification` with argv | `delivered` is the exit status; macOS has no delivery read-back. `notify.list` is what this helper process posted; there is no public list of other apps' notifications |
| `utilities.notify.focus` | `/usr/bin/shortcuts run "Omnis Focus" --input-path` | state read from `~/Library/DoNotDisturb/DB/Assertions.json` (needs Full Disk Access); unreadable is `E_PARTIAL` |

Manual live checks (never in tests): with `OMNIS_MACOS_HELPER` set and no fixture, (1) `apps.inspect` for Finder; (2) grant Accessibility, `windows.list`, then tile a TextEdit window; (3) `calendar.create` then `remove` against a disposable calendar and approve the prompt; (4) copy text from a password manager and confirm `clipboard.read` reports `concealed`; (5) install an "Omnis Focus" shortcut that reads its input, then call `notify.focus` on and off; (6) `notify.post`. Tests: `src/groups/helper-apps-utilities.test.ts`.
