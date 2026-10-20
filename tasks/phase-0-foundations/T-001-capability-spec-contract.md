# T-001 capability-spec contract

| Field | Value |
|---|---|
| Phase | Phase 0 — Foundations |
| Depends on | T-000 |
| PRD use cases | all |
| Target path | `packages/capability-spec` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Define the one contract that every tool and the harness share: capability schema, risk tier 0–3, rung T0–T5, ToolResult, error taxonomy.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `packages/capability-spec/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `packages/capability-spec`
- Row for `T-001` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [x] Zod schemas exported
- [x] ToolResult carries before, after, dry_run and undo_handle
- [x] error codes enumerated
- [x] unit tests cover tier and rung enums
- [x] no imports other than zod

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

Recorded choices. None of them change a decision in `docs/adr/`.

- Escalation trigger ids are the six argument patterns named in `ARCHITECTURE.md` §6. This package stores them. T-005 decides when an argument matches.
- `undo_unavailable_reason` is required when `undo_handle` is null, so a missing handle always has a written reason.
- Production modules import only `zod` (plus relative files). The test file imports `vitest` and `node:fs` with an inline boundary disable, because ADR-0002 forbids any other production import and the tests have to read source.
- `packages/capability-spec/src/index.ts` is integrator-owned. This branch updates it: T-001 is the only writer in B1, and "Zod schemas exported" is the package entry.
- "PRD use cases: all" means the contract underlies them. Traceability rows stay Planned until a golden task passes.
