# T-106 Live native helper wiring

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up (runs alongside phase 2) |
| Depends on | T-100, T-101, T-102, T-103, T-104, T-105, T-130 (all Done) |
| PRD use cases | UC-SYS-001…021, UC-UTL-001…004 |
| Target path | `packages/tools/native-os/helpers/macos-swift/Sources/`, `packages/tools/native-os/server/src/groups/` |
| Size | L (three lanes) |
| Owner | Builder subagents |
| Reviewer | Claude (architect) |

## Why

Gate 1 found that the native-OS tools pass their tests against fakes but cannot reach macOS. The Swift helper's dispatch switch (`Sources/Bridge.swift`) handles only `permissions.*`. `Power.swift` exists but its hook was never added. Audio, display, connectivity, apps and utilities have no Swift implementation, and display and apps default to an "unconfigured" host. Every live native call returns `E_UNSUPPORTED` today. This is safe, but phase 1 does nothing on a real Mac until this lands.

## Goal

Each native-OS group reaches macOS through the helper when `OMNIS_MACOS_HELPER` is set, with the same capability contract (tiers, `dry_run`, read-back, undo) that the TypeScript groups already enforce. Unset or unbuilt helper keeps returning `E_UNSUPPORTED` with the existing explanation.

## Lanes

| Lane | Groups | Swift files (new) | TypeScript |
|---|---|---|---|
| L1 | power (wire existing), audio, display | `Audio.swift`, `Display.swift` (+ use `Power.swift`) | bind audio, display and power to the live helper session by default |
| L2 | connectivity (wifi, bluetooth, airplane, input, storage) | `Connectivity.swift` | bind connectivity to the live session |
| L3 | apps, windows, utilities | `Apps.swift`, `Utilities.swift` | bind apps and utilities to the live session |

## Rules

1. **Method names come from the TypeScript group.** Read the group file and its README section for every helper method it calls and the exact `after` shape it expects. Do not rename methods.
2. **Dispatch is per lane.** Each lane writes one entry point per group, `func <group>Dispatch(method: String, params: [(String, JSON)], dryRun: Bool) -> JSON?`, returning `nil` for methods it does not own. Do **not** edit the switch in `Bridge.swift`; list the one-line hook you need in your report. The integrator adds all hooks in one commit.
3. **Public macOS APIs first.** Use the mechanism in `ARCHITECTURE.md` §7.1 for each use case. Where only a private API or a command-line tool works (DisplayServices, CoreBrightness, `blueutil`-style IOBluetooth), isolate it in one function with a comment naming the risk. If a mechanism needs a permission, call the existing permission probe first and return `E_DENIED` with the permission name when it is missing.
4. **Dry run never mutates.** Every write method honours `dry_run` and returns the planned change.
5. **Read back.** Every write is followed by a read; `after` is the read value, not the requested value.
6. **Tests never touch the real OS.** Follow the existing fixture pattern (`OMNIS_PERMISSION_FIXTURE`, `powerFixtureFromProcess`): each new Swift file reads an `OMNIS_<GROUP>_FIXTURE` environment variable and serves fixture state when it is set. Bridge tests in TypeScript compile the helper (as `bridge.test.ts` does) and exercise each method through the fixture. Live mutations are manual checks only, listed in the group's README.
7. **Toolchain.** Compile with `/usr/bin/swiftc -parse-as-library` as `bridge.test.ts` does. Link only what the existing helper links unless a framework is strictly required; if you add one (CoreAudio, CoreWLAN, IOBluetooth, EventKit, ApplicationServices), report it.
8. Tools import only `capability-spec`, `shared` and their own folder. No new npm dependencies.

## Acceptance criteria

- [ ] With `OMNIS_MACOS_HELPER` set and the fixture variable set, every helper method each TypeScript group calls returns a non-`E_UNSUPPORTED` result through the real compiled helper (one test per method).
- [ ] With the helper unset, each group still returns `E_UNSUPPORTED` with the existing explanation (one test per group).
- [ ] `dry_run: true` produces no fixture-state change for every write method.
- [ ] Each write's `after` comes from a read.
- [ ] Each group's README lists the manual live checks (exact steps) and any private API or framework used.
- [ ] Lint, typecheck and the full test suite pass.

## Out of scope

Windows and Linux helpers (T-400, T-410). New capabilities. Changing tiers or rungs.
