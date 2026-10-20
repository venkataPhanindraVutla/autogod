# T-100 Swift helper scaffold and bridge

| Field | Value |
|---|---|
| Phase | Phase 1 — macOS core |
| Depends on | T-002 |
| PRD use cases | — |
| Target path | `packages/tools/native-os/helpers/macos-swift` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Swift helper with a JSON bridge to the tool server and a permission probe for Accessibility, Screen Recording, Microphone and Automation.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `packages/tools/native-os/helpers/macos-swift/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `packages/tools/native-os/helpers/macos-swift`
- Row for `T-100` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [ ] Probe reports each permission state
- [ ] bridge round-trip test passes
- [ ] a denied permission returns a typed error

## Out of scope

- Anything listed in a later task in `tasks/STATUS.md`
- New capabilities not named in this brief
- UI beyond what this brief names

## Safety checklist (answer in the PR)

- [ ] Every mutating capability declares tier, dry_run, an idempotency key, and an undo handle (or the reason it has none)
- [ ] No secret, file body or screenshot is written to logs
- [ ] Tainted (untrusted) input never reaches a tier ≥2 argument
- [ ] Model calls go through `ModelGateway` only
- [ ] Layer boundaries respected (`tools/*` imports only `capability-spec` and `shared`; `harness` never imports `tools/*`)

## Done when

PR merged with passing tests, README updated, STATUS row moved to Done, zero boundary-lint violations, and the reviewer's five gates passed (see `tasks/README.md`).

## Questions

_Cursor: list anything ambiguous here instead of guessing. Do not proceed on an assumption that changes behavior._

## Module layout (required, decided before parallel work)

This task creates the native-os server skeleton so that T-101…T-105 and T-130 can run in parallel without editing the same file. Create:

```
packages/tools/native-os/server/src/
  registry.ts            (integrator-owned: imports each group's register function)
  groups/audio.ts        (T-101)
  groups/display.ts      (T-102)
  groups/connectivity.ts (T-103)
  groups/power.ts        (T-104)
  groups/apps.ts         (T-105)
  groups/utilities.ts    (T-130)
```

Each group file exports an empty `register(server)` function that T-100 wires through `registry.ts`. Later tasks fill only their own group file and its tests.
