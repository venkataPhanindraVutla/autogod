# T-125 IDE, refactor and Codex worker

| Field | Value |
|---|---|
| Phase | Phase 1 — macOS core |
| Depends on | T-120 |
| PRD use cases | DEV-001, DEV-002, DEV-003 |
| Target path | `packages/tools/dev-infra/codex` |
| Size | L |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

IDE open, ripgrep search and replace with preview, LSP rename or ast-grep refactor, and a Codex worker confined to a git worktree.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `packages/tools/dev-infra/codex/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `packages/tools/dev-infra/codex`
- Row for `T-125` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [ ] Refactors use LSP or ast-grep, never text replace
- [ ] Codex worker can write only inside its worktree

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
