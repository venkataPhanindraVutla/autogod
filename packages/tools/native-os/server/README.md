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

## Live helper wiring, lane L1 (T-106): power, audio, display

With `OMNIS_MACOS_HELPER` set, audio, display and power bind to one shared helper session (`src/helper-session.ts`). Unset: audio and display return `E_UNSUPPORTED` as before, power keeps its local `pmset` host. Only `OMNIS_<GROUP>_FIXTURE` variables are forwarded to the helper.

Hook for `Bridge.swift` (in the `default:` branch, before the final `failure`):

```swift
if let result = audioDispatch(method: method, params: params, dryRun: dryRun) { return result }
if let result = displayDispatch(method: method, params: params, dryRun: dryRun) { return result }
if method.hasPrefix("power.") { return powerDispatch(method: method, params: params, dryRun: dryRun, source: powerFixtureFromProcess()) }
```

No framework is linked. `Audio.swift` and `Display.swift` call CoreAudio, CoreGraphics, CoreFoundation, IOKit, DisplayServices and CoreBrightness through `dlopen`/`dlsym`, because `import` of a system framework does not compile under the Command Line Tools here. Private APIs, each in one function with a risk comment: DisplayServices brightness (built-in), IOAVService DDC/CI (external, Apple Silicon), CBBlueLightClient (Night Shift; Kelvin is never exposed, so live Kelvin is `null`). Live modes use public CoreGraphics, session-only; rotation changes and `secondary_only` are `E_UNSUPPORTED`.

Manual live checks (never run by tests):
1. Audio: set `OMNIS_MACOS_HELPER`, call `native.audio.set_volume` `{action:'set',level:30}`; `after.volume` must equal the System Settings slider; undo with the returned handle. `set_route` list, then switch output to another device and back. `set_input_gain` on a mic that exposes gain.
2. Display: `native.display.set_brightness` builtin 50 then undo; external on a DDC monitor, and on a dock without DDC expect the DDC limitation. `night_shift` enabled true then false. `set_mode` to a listed resolution, confirm, and let an unconfirmed one revert after 15 s.
3. Power: `native.power.battery`, `native.diag.resources`, `native.power.profile` low_power then balanced. Do not run `transition` live except on a machine you can restart.
