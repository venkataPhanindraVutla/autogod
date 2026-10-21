# `packages/tools/native-os/helpers/macos-swift`

**Responsibility:** Swift helper: Accessibility, CoreAudio, CoreWLAN, EventKit, ScreenCaptureKit, Vision. T-100 is the JSON bridge and the permission probe. Later tasks add the other frameworks.

**Owning tasks:** T-100

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

The helper is a separate process. The tool server talks to it over stdin/stdout, one JSON object per line. This is not MCP; MCP stops at the tool server (`@omnis/shared`). The helper binary is `omnis-macos-helper`.

It links only libSystem. Every framework is opened and every symbol resolved in one file, `Sources/Runtime.swift` (see "Runtime layer" below). Permission reads go through the C entry points so the build does not need the Foundation Swift overlay, and so the probe cannot prompt:

| Permission | Read | Not called |
|---|---|---|
| Accessibility | `AXIsProcessTrusted` | `AXIsProcessTrustedWithOptions` |
| Screen Recording | `CGPreflightScreenCaptureAccess` | `CGRequestScreenCaptureAccess` |
| Microphone | `authorizationStatusForMediaType:` (`AVMediaTypeAudio`) | `requestAccessForMediaType:` |
| Automation | `AEDeterminePermissionToAutomateTarget` with `askUserIfNeeded` false | the same call with true |

## Wire format

Request: `{"id":"<string>","method":"<string>","params":{},"dry_run":false}`

Response: `{"id":"<string or null>","result":<ToolResult>}`

`ToolResult` uses only `E_UNSUPPORTED`, `E_DENIED`, `E_TIMEOUT`, and `E_PARTIAL`. Both methods are reads (tier 0, rung T0). `undo_handle` is null because a probe does not change anything. They are helper methods, not MCP registrations: `registry.ts` stays empty of capabilities so T-101…T-105 and T-130 can fill their own group files.

| Method | What it does |
|---|---|
| `permissions.probe` | `after` has `accessibility`, `screen_recording`, `microphone`, `automation`. Each value is `granted`, `denied`, `restricted`, or `not_determined`. |
| `permissions.require` | `params.permission` is one of those four. `granted` is ok. `denied` and `restricted` are `E_DENIED`. `not_determined` is `E_DENIED` ("has not been granted") so a later call cannot proceed. |

`params.target_bundle_id` is optional and only affects Automation. It must be a bundle id (`A–Z`, `a–z`, `0–9`, `.`, `-`, at most 200 characters). Anything else is `E_UNSUPPORTED` and is not echoed.

Live mappings, when `OMNIS_PERMISSION_FIXTURE` is unset:

- Accessibility and Screen Recording are booleans. Not trusted is `denied`. The public read cannot split "never asked" from "denied" without prompting.
- Microphone uses `AVAuthorizationStatus` (`0` not determined, `1` restricted, `2` denied, `3` authorized).
- Automation with no target is `not_determined` (there is no process-wide grant, and the API is not called). With a target, `0` is granted, `-1743` is denied, `-1744` is not determined. `-600` (`procNotFound`, target not running) is `E_UNSUPPORTED` and does not invent a state.

A bad line, an unknown method, or a value that is not one of the four states is `E_UNSUPPORTED`. The explanation does not include the request body. Stdout is only response lines. The process does not log.

## Runtime layer (`Sources/Runtime.swift`)

The Command Line Tools on this machine cannot compile any file that does `import Foundation` ("redefinition of module 'SwiftBridging'"), so no group imports a framework. `Runtime.swift` is the only file that calls `dlopen`, `dlsym` or `objc_msgSend` (a static test, `helper-runtime.test.ts`, enforces it):

| Piece | What it gives the groups |
|---|---|
| `Runtime` | `open`, `framework`, `privateFramework`, typed `symbol` and `data` lookups; shared handles for CoreFoundation, CoreGraphics, IOKit, ApplicationServices |
| `ObjCBridge` | libobjc class, selector and typed `objc_msgSend` calls, autorelease pools (Apps, Utilities, Display night shift, Permissions microphone, Connectivity CoreWLAN, GUI) |
| `CF` | CFString, CFArray, CFBoolean, CFNumber, CFData, CFRelease, run loop pumping |
| `AXRuntime` | public AXUIElement calls (Apps windows, GUI element tree) |
| `CGRuntime` | CGEvent posting, HID input counters, main display size, `CGWindowListCreateImage` plus ImageIO PNG encode (arm64 only) |

Frameworks loaded: CoreFoundation, CoreGraphics, IOKit, ApplicationServices, AppKit (lazy), EventKit (lazy), CoreAudio, CoreWLAN (lazy, Wi-Fi join only), ImageIO (lazy), AVFoundation (lazy), the AE framework under CoreServices (lazy), and the private DisplayServices and CoreBrightness.

Private APIs, each in one function with a `RISK` comment: `_AXUIElementGetWindow` (`axWindowNumber`, Runtime.swift), DisplayServices brightness (`displayServicesBrightness`), IOAVService DDC (`ddcBrightness`), CBBlueLightClient (`nightShiftClient`), all in Display.swift except the first. A missing symbol returns `E_UNSUPPORTED`.

### Wi-Fi join and the password

`net.wifi.connect` associates through CoreWLAN: `CWWiFiClient.sharedWiFiClient` -> `interface` -> `scanForNetworksWithName:error:` -> `associateToNetwork:password:error:` (`coreWLANJoin` in Connectivity.swift). The password arrives as a JSON param on the helper's stdin, is held in memory, and goes to CoreWLAN. It is on no command line: `networksetup -setairportnetwork` is gone. Status and power still use `networksetup` with no secret. Risk: macOS 14+ can hide SSIDs from a process without Location Services access, which makes the scan find nothing (`E_UNSUPPORTED`, "the network was not found").

Test seam: a connectivity fixture with `spawn_log` and `commands` makes the live Wi-Fi code record every would-be command (argv, one JSON array per line) and answer from canned text instead of running it; the join is simulated against `wifi.networks`. `helper-wifi-join.test.ts` uses it to prove no argv holds the password.

Manual live check for join (changes the real network): `printf '%s\n' '{"id":"1","method":"net.wifi.connect","params":{"ssid":"<ssid>","password":"<psk>"}}' | omnis-macos-helper`, while a second shell runs `while true; do ps -axww -o args= | grep -F -- '<psk>' | grep -v grep; done` (nothing should print), then confirm `net.wifi.status` reports the SSID.

### GUI live input is opt-in

With no `OMNIS_GUI_FIXTURE`, the mutating `gui.*` methods act on the real OS only when `OMNIS_GUI_LIVE=1`; otherwise they return `E_UNSUPPORTED` and post nothing (`dry_run` still returns the plan). The launcher (T-017) sets it for production only.

## Build state: no Package.swift

A `Package.swift` is not possible on this toolchain: `swift build` and `swift test` need `import Foundation`/XCTest, which the installed Command Line Tools cannot compile. The state is documented here instead of adding a manifest that cannot build. To enable it, the user must repair the Command Line Tools (`sudo rm -rf /Library/Developer/CommandLineTools && xcode-select --install`) or install Xcode, then add a `Package.swift` so `swift test` runs `Tests/`. Until then every build and test uses `/usr/bin/swiftc -parse-as-library`, as `test-helper-binary.ts` does.

## Tests

In-process checks (no TCC calls). The fixture file is what `OMNIS_PERMISSION_FIXTURE` points at; tests pass the parsed states in directly as well.

```sh
cd packages/tools/native-os/helpers/macos-swift
/usr/bin/swiftc -parse-as-library -o "$TMPDIR/omnis-bridge-tests" \
  $(ls Sources/*.swift | grep -v Main.swift) Tests/BridgeTests.swift
"$TMPDIR/omnis-bridge-tests"
```

The tool server drives the same binary. Its tests set `OMNIS_PERMISSION_FIXTURE` and do not call the live entry points.

## Manual check

Unset `OMNIS_PERMISSION_FIXTURE`. This reads the real grants and does not prompt. Automation stays `not_determined` unless you pass a running app's bundle id.

```sh
cd packages/tools/native-os/helpers/macos-swift
/usr/bin/swiftc -parse-as-library -o "$TMPDIR/omnis-macos-helper" Sources/*.swift
printf '%s\n' '{"id":"1","method":"permissions.probe"}' | "$TMPDIR/omnis-macos-helper"
printf '%s\n' '{"id":"2","method":"permissions.probe","params":{"target_bundle_id":"com.apple.finder"}}' | "$TMPDIR/omnis-macos-helper"
```

`swift-format` is not on this machine, so the sources are not passed through it.

## Keychain (T-108)

`Keychain.swift` owns `keychain.get|set|delete|exists` on generic passwords through Security.framework (loaded in `Runtime.swift`). Params: `service` (must start with `omnis.`, else `E_DENIED` before any Security call), `account` (1-128 printable), `secret` (set only, in the JSON, never argv). Items are `AfterFirstUnlockThisDeviceOnly` and not synchronised. `OMNIS_KEYCHAIN_FIXTURE=<file>` swaps the Keychain for a JSON file (tests only).

Manual live check: pipe `keychain.set` for service `omnis.test`, `keychain.get` it back, `keychain.delete` it, and view the item in Keychain Access in between.
