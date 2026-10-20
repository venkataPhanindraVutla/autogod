# T-012 Watchdog (Rust)

| Field | Value |
|---|---|
| Phase | Phase 0 — Foundations |
| Depends on | T-000 |
| PRD use cases | SAF-002 |
| Target path | `apps/watchdog` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Separate process with a global kill hotkey, process-group reaper, heartbeat and input-lock release.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `apps/watchdog/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `apps/watchdog`
- Row for `T-012` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [x] Hotkey kills a child process group within 1s
- [x] harness hang triggers halt
- [x] input lock released after kill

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

- `cargo test` calls `Watchdog::on_hotkey`, which is the function the OS hook invokes. Registering Ctrl+Opt+Shift+. inside the test would need Accessibility permission and would steal the chord. The manual check is in `apps/watchdog/README.md`.
- The input lock is a file the halt path deletes. The GUI lock service is a later task; this is the release the watchdog can perform without importing it.
- Heartbeat timeout defaults to 3s. A missing file means the harness has not started and does not halt. An unparseable file means the harness cannot be shown to be alive, so it does halt.
