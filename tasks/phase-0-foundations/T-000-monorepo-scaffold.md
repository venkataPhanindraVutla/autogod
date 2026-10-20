# T-000 Monorepo scaffold

| Field | Value |
|---|---|
| Phase | Phase 0 — Foundations |
| Depends on | — |
| PRD use cases | — |
| Target path | `(repo root)` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Create the pnpm + turbo TypeScript monorepo with import-boundary lint, Vitest and CI.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `(repo root)/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `(repo root)`
- Row for `T-000` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [x] pnpm install succeeds
- [x] pnpm test runs from root
- [x] ESLint rule fails on a packages/harness → packages/tools import
- [x] CI runs lint and tests on every push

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

Scaffold choices the brief left open. None of them change product behavior.

- Workspace scope is `@omnis/*`: `@omnis/capability-spec`, `@omnis/shared`, `@omnis/harness`, and `@omnis/harness/ipc`.
- Boundary lint is the ESLint rule `omnis/layer-boundaries`. A tool server is the first directory under `packages/tools/`. Imports inside that directory are allowed. Imports across those directories are rejected.
- `packages/harness/src/ipc/index.ts` is an empty module so the app entry path exists. T-003 replaces the body.
- Package `exports` point at TypeScript source because this scaffold does not emit JavaScript. A later task should switch those to emitted `.js` before plain Node loads the package.
- Dependent tasks stay Blocked. Claude marks them Ready after this merges.
- pnpm 12 reads `allowBuilds` from `pnpm-workspace.yaml`. `esbuild` is allowed because Vitest's transformer installs a native binary.
