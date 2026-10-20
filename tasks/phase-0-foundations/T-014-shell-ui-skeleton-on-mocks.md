# T-014 Shell UI skeleton on mocks

| Field | Value |
|---|---|
| Phase | Phase 0 — Foundations |
| Depends on | T-000 |
| PRD use cases | — |
| Target path | `apps/shell/ui` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Tray, command bar, timeline, confirm sheet and takeover panel, rendered from mock data.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `apps/shell/ui/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `apps/shell/ui`
- Row for `T-014` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [x] All panels render from fixtures
- [x] no harness import
- [x] shadcn components
- [x] light and dark themes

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

- `pnpm-workspace.yaml` is integrator-owned. `apps/*` does not include `apps/shell/ui`, so this branch adds that one glob. The lockfile is left for the batch integrator.
- Components use relative imports. The `@/` alias was not added to the root Vitest config.
- Tests call `renderToStaticMarkup`, so they stay on the node environment and do not add jsdom to the root package.
- Fixture types are local. This task does not depend on T-001, and the parallel branch does not have the contract yet.
