# T-107 Swift runtime consolidation and secure Wi-Fi join

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up |
| Depends on | T-106, T-230 (Done) |
| Target path | `packages/tools/native-os/helpers/macos-swift/Sources` |
| Size | M |

## Why
This machine's Command Line Tools cannot compile any `import Foundation`. Lanes L1 and L3 worked around it by loading frameworks with `dlopen`/`dlsym` and the Objective-C runtime, each with its own copy of that code. L2 fell back to `networksetup`, which passes Wi-Fi passwords as a visible command-line argument. GUI.swift's live code sits behind `#if GUI_LIVE` and has never been compiled.

## Goal
One shared runtime-loading layer, no secret on any command line, and GUI live code compiled.

## Requirements
1. Move the `dlopen`/`dlsym`/Objective-C runtime helpers (L3's `ObjCBridge`, L1's CoreAudio/CoreGraphics/IOKit loaders) into one `Runtime.swift`; every group uses it.
2. Wi-Fi join via CoreWLAN through the runtime (`CWWiFiClient`/`CWInterface` associate with the password held in memory). Remove the password from every process argument. Test that no spawned command line contains the password.
3. Port GUI.swift's live code (AXUIElement, CGEvent, CGWindowList) to the runtime layer, remove `#if GUI_LIVE`, and keep fixture mode for tests.
4. Every private API stays isolated in one function with a risk comment.
5. If the user repairs the toolchain (or installs Xcode), add a `Package.swift` so `swift test` runs the Swift unit tests; until then document the state.

## Acceptance
- [ ] No duplicated runtime-loading code across Sources.
- [ ] No password in any spawned argv (test).
- [ ] GUI.swift live code compiles without a feature flag.
- [ ] Full helper builds with `swiftc -parse-as-library`; native-os and gui-automation tests pass.
