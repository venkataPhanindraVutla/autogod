# `packages/tools/native-os/helpers/macos-swift`

**Responsibility:** Swift helper: Accessibility, CoreAudio, CoreWLAN, EventKit, ScreenCaptureKit, Vision. T-100 is the JSON bridge and the permission probe. Later tasks add the other frameworks.

**Owning tasks:** T-100

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

The helper is a separate process. The tool server talks to it over stdin/stdout, one JSON object per line. This is not MCP; MCP stops at the tool server (`@omnis/shared`). The helper binary is `omnis-macos-helper`.

It links only libSystem. Permission reads go through the C entry points so the build does not need the Foundation Swift overlay, and so the probe cannot prompt:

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

## Tests

In-process checks (no TCC calls). The fixture file is what `OMNIS_PERMISSION_FIXTURE` points at; tests pass the parsed states in directly as well.

```sh
cd packages/tools/native-os/helpers/macos-swift
/usr/bin/swiftc -parse-as-library -o "$TMPDIR/omnis-bridge-tests" \
  Sources/JSON.swift Sources/Permissions.swift Sources/Bridge.swift Tests/BridgeTests.swift
"$TMPDIR/omnis-bridge-tests"
```

The tool server drives the same binary. Its tests set `OMNIS_PERMISSION_FIXTURE` and do not call the live entry points.

## Manual check

Unset `OMNIS_PERMISSION_FIXTURE`. This reads the real grants and does not prompt. Automation stays `not_determined` unless you pass a running app's bundle id.

```sh
cd packages/tools/native-os/helpers/macos-swift
/usr/bin/swiftc -parse-as-library -o "$TMPDIR/omnis-macos-helper" \
  Sources/JSON.swift Sources/Permissions.swift Sources/Bridge.swift Sources/Main.swift
printf '%s\n' '{"id":"1","method":"permissions.probe"}' | "$TMPDIR/omnis-macos-helper"
printf '%s\n' '{"id":"2","method":"permissions.probe","params":{"target_bundle_id":"com.apple.finder"}}' | "$TMPDIR/omnis-macos-helper"
```

`swift-format` is not on this machine, so the sources are not passed through it.
