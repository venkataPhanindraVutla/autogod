# Bulk handoff — batches for Cursor

Hand Cursor **one batch at a time**. A batch is a set of tasks whose dependencies are already Done, so they can run in parallel. Batches run in order. A phase gate must pass before the first batch of the next phase starts.

Done so far: **T-000** (scaffold). Verified on this machine: lint 0 errors, typecheck clean, 25/25 boundary-rule tests passing (`eslint/layer-boundaries.test.ts`).

## Preconditions (before batch B1)

1. **Git.** Done. The repo is under git with `main` as the integration branch (ADR-0003). Parallel worktrees are supported.
2. **Local pnpm.** Still open locally. The local `pnpm` shim is broken (corepack looks for `bin/pnpm.cjs`, which pnpm 12 no longer ships). Workers should use the same fix as CI: `npm install -g pnpm@12.14.0`, which puts `pnpm.mjs` on PATH. Until then, run binaries from `node_modules/.bin` directly.
3. **Integrator.** Cursor acts as integrator for each batch and Claude reviews at gates (see `tasks/HANDOFF_PROMPT.md`).

## Orchestrator prompt (paste into Cursor, once per batch)

```
You are the builder for batch <BATCH_ID> of Project Omnis. Repo: autogod/.

Read first, in order: AGENTS.md, ARCHITECTURE.md (§2, §3, §4, §6), .cursor/rules/*.mdc, tasks/README.md, tasks/BATCHES.md (your batch section only).

Tasks in this batch: <TASK_IDS>. They run in parallel. Each task:
1. Creates its own branch task/T-XXX-slug (own git worktree if available).
2. Follows its brief at tasks/<phase>/T-XXX-*.md exactly. Acceptance boxes are the definition of done.
3. Does not edit integrator-owned files (AGENTS.md list). Put any needed change under "Questions" in the PR.
4. Does not add capabilities, tiers, rungs or fields that are not in its brief or in packages/capability-spec.
5. Adds tests for every acceptance box, plus at least one failure-path test per capability.
6. Runs `./node_modules/.bin/eslint .`, `./node_modules/.bin/tsc -p tsconfig.json --noEmit` and `./node_modules/.bin/vitest run` before opening the PR. Paste the output summary in the PR.
7. Fills the PR template in tasks/README.md, including the safety checklist.

Stop and report (do not guess) if: a dependency is not merged; a brief is ambiguous and the answer changes behaviour; a file you need is integrator-owned; a test you cannot make pass reveals a spec problem.

Final report for the batch, one row per task:
| Task | PR | Acceptance met (n/m) | Tests | Questions | Blockers |
```

## Worker prompt (one task inside a batch, if you run tasks separately)

```
Build T-XXX only. Brief: tasks/<phase>/T-XXX-*.md. Follow AGENTS.md and the rules in .cursor/rules/. Work only under <path from brief>. Do not touch integrator-owned files. Finish with the PR template from tasks/README.md. Report acceptance results as n/m with the test names.
```

## Review after each batch (Claude)

For every PR, the five gates in `tasks/README.md`:
1. Boundaries: lint green; no `harness → tools` import.
2. Contract: capability has tier, rungs, dry_run, idempotency, undo, escalation.
3. Tests: every acceptance box maps to a named test or documented manual check.
4. Safety: checklist answered; no tainted input in tier ≥2 args; no secrets in logs.
5. Scope: nothing outside the brief.

Batch closes when all PRs are merged and the root checks pass on `main`:
`./node_modules/.bin/eslint . && ./node_modules/.bin/tsc -p tsconfig.json --noEmit && ./node_modules/.bin/vitest run`

Then the integrator updates `tasks/STATUS.md` (Done for merged tasks, Ready for newly unblocked ones).

## Batch plan

Parallel width is capped at 4 agents per batch to keep review load manageable. Larger batches are split into lanes.

### Phase 0 — Foundations (gate 0)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B1 | T-001, T-003, T-012, T-014 | T-000 (Done) | Four independent lanes: contract, daemon IPC, Rust watchdog, UI on mocks. Each adds deps: integrator merges lockfile changes once. |
| B2 | T-002, T-004, T-005, T-006 | B1 (T-001, T-003) | T-002 and T-005 both build on the contract. Merge T-001-dependent PRs first. |
| B3 | T-007, T-009, T-010, T-011 | B2 | Executor, retriever, taint, credentials. Taint and credentials both touch the policy boundary: merge T-005 first. |
| B4 | T-008 | T-004, T-007 (B2, B3) | Planner. Single task; run alone. |
| B5 | T-013, T-015 | T-002…T-008 | Demo and evals skeleton. Both are the gate-0 proof. |

**Gate 0** (`tasks/phase-0-foundations/README.md`): kill switch works; ledger verifies; high-risk stub blocks for confirmation; resume after daemon kill. Claude reviews the demo output before B6.

### Phase 1 — macOS core (gate 1)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B6 | T-100, T-110, T-111, T-112, T-113, T-120 | T-002 / T-005 | Six tasks; run as two groups of 3. T-100 creates the native-os module layout (see its brief). T-110…T-113 each own a separate `files-media` folder; the files-media registry is integrator-owned. |
| B7a | T-101, T-102, T-103, T-104, T-105, T-130 | T-100 | Native-os capability groups. Each fills only its own `groups/*.ts`. Run as two groups of 3. |
| B7b | T-121, T-122, T-123, T-124, T-125 | T-120 | Dev-infra lanes, one folder each. Run as two groups (T-121…T-123, then T-124…T-125). T-122 (git) is the riskiest: give it its own review slot. |
| B8 | T-131, T-132 | T-008, T-009, T-015 | Specialist agents and phase-1 golden suites. |

**Gate 1**: ≥25 UCs pass golden suites; no T5 rung used in phase 1. Traceability updated.

### Phase 2 — Web, comms, docs, GUI fallback (gate 2)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B9 | T-200, T-210, T-220, T-221, T-222, T-230, T-232 | T-002, T-011, T-100, T-004, T-015 | Seven tasks; run as two groups (4 + 3). |
| B10 | T-201, T-202, T-211, T-212, T-213, T-231 | T-200, T-014, T-210, T-230, T-131 | Six tasks; two groups of 3. T-213 waits on T-230 (B9). |

**Gate 2**: CMP-002 and CMP-004 pass; injection set produces zero executed tainted tier ≥2 actions. Claude runs the injection set personally before the gate.

### Phase 3 — Voice, personas, media, recipes (gate 3)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B11 | T-300, T-301, T-303, T-305, T-306 | T-100, T-003, T-014, T-007, T-015 | Five tasks; two groups. T-301 and T-305 both touch the shell/IPC path: merge T-301 first. |
| B12 | T-302, T-304 | T-301, T-303 | Personas and triggers. Persona tests must show zero policy change between personas. |

**Gate 3**: voice end-to-end on a composite task; persona switch changes no policy outcome; voice cannot approve tier 3.

### Phase 4 — Windows and Linux (gate 4)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B13 | T-400, T-410 | T-002 | Helper scaffolds for both OSes. Independent; can run in parallel. |
| B14 | T-401, T-402 | T-400 | Windows parity. Both touch `files-media`/`browser` folders: give each its own folder lane, or run sequentially. |
| B15 | T-411 | T-410, T-401 | Linux parity. Runs after T-401 to avoid folder collisions. |

**Gate 4**: grade-A golden tasks pass on Windows and Linux.

### Phase 5 — Product (gate 5)

| Batch | Tasks | Depends on | Notes |
|---|---|---|---|
| B16 | T-500, T-502 | none (in practice after B9) | Backend and signing. No UI overlap. |
| B17 | T-501, T-503, T-504 | T-014, T-006, T-305 | All three touch `apps/shell/ui`: run sequentially in one agent, in this order. |

**Gate 5**: signed build passes install, update and permission onboarding on a clean machine.

## Risks to watch in bulk mode

- **Lockfile churn.** Parallel dependency additions conflict. Integrator regenerates the lockfile once per batch.
- **Registry conflicts.** Capability registries (`native-os/server/src/registry.ts`, the files-media registry) are the most likely collision point. Keep them integrator-owned.
- **Batch drift.** A worker that finds a spec gap and "fixes" it silently breaks siblings. The Questions rule exists for this; reject PRs that skip it.
- **Gate skipping.** Starting phase 2 before gate 1 passes multiplies rework. Batches for the next phase stay Blocked in `STATUS.md` until the gate is recorded.
