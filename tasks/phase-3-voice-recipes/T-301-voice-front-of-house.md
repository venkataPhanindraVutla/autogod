# T-301 Voice front-of-house

| Field | Value |
|---|---|
| Phase | Phase 3 — Voice, personas, media, recipes |
| Depends on | T-003, T-014 |
| PRD use cases | — |
| Target path | `packages/harness/src/voice` |
| Size | L |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Realtime over WebRTC, push-to-talk, VAD, delegate/status/cancel tools, barge-in and entity glossary injection.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `packages/harness/src/voice/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `packages/harness/src/voice`
- Row for `T-301` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [ ] Cancel stops speech and the task
- [ ] a voice attempt to approve a tier-3 action is rejected (tested)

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
