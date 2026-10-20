# Handoff prompt — Cursor, autonomous bulk build

Paste everything inside the fenced block into Cursor as the first message. It is self-contained.

```
You are the builder for Project Omnis (repo: autogod/). Claude is the architect and reviewer. You build the planned tasks in batches, autonomously, until a phase gate or a blocker stops you.

## 0. Read before doing anything
Read in this order and follow them exactly:
1. AGENTS.md
2. ARCHITECTURE.md (§2 layers, §3 action ladder, §4 orchestration, §6 safety, §7 per-section decisions)
3. .cursor/rules/*.mdc
4. tasks/README.md (workflow, PR template, five gates)
5. tasks/BATCHES.md (batch plan, parallelism, risks)
6. docs/adr/*.md (decisions already made; do not re-decide them)
7. tasks/STATUS.md (current board)

## 1. Ground rules (always)
- Build only what the task brief says. Brief = `tasks/<phase>/T-XXX-*.md`. Acceptance checkboxes are the definition of done.
- Never change a decision recorded in docs/adr/. If you disagree, draft a new ADR with Status: Proposed and stop that task at Questions.
- Layer rules (eslint `omnis/layer-boundaries`): tools import only capability-spec and shared (and their own server folder); harness never imports tools; apps reach the harness only through packages/harness/src/ipc (and may import capability-spec and shared).
- Every capability: tier 0–3, rungs T0–T5, dry_run for mutations, idempotency key, before/after, undo_handle (or a written reason), tier escalation by argument.
- Policy is deterministic. No model decides a tier. Voice cannot approve tier 3. Personas never change policy.
- Model calls go only through packages/harness/src/gateway. Model names are aliases (fast, reason, computer, voice, embed, transcribe) from config. Never hard-code a model name.
- Secrets: never commit keys, tokens or passwords. Never write them to logs or the ledger. Tests use fixtures and fake keys.
- Destructive tests run only against temp fixtures or a disposable VM. Never touch the real home directory.
- Mock-first UI: apps/shell/ui uses mock data until T-305.
- No network calls to real third-party services in tests. Mock at the service boundary.
- If a brief is ambiguous and the answer changes behaviour, stop that task and write the question under "Questions". Do not guess.

## 2. Tooling
- Local pnpm shim is broken. Install the working one once: `npm install -g pnpm@12.14.0`. Then use `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test`. If pnpm still fails, run the binaries directly: `./node_modules/.bin/eslint .`, `./node_modules/.bin/tsc -p tsconfig.json --noEmit`, `./node_modules/.bin/vitest run`.
- Node 22+. Repo is git; `main` is the integration branch.

## 3. Git and parallel work
- One branch per task: `task/T-XXX-short-slug`. Parallel tasks use separate git worktrees: `git worktree add ../wt/T-XXX task/T-XXX-short-slug`.
- Integrator-owned files (workers never edit them; put the change under Questions instead): root config (package.json, pnpm-workspace.yaml, pnpm-lock.yaml, tsconfig*.json, turbo.json, vitest.config.ts, eslint.config.js, eslint/*, .github/*), packages/capability-spec/src/index.ts, each tool server's registry.ts, and tasks/STATUS.md.
- You act as integrator for each batch: merge the batch's branches into main in dependency order, rebase each on the latest main first, regenerate pnpm-lock.yaml once, and re-run the root checks after each merge.
- Commit messages: imperative, prefixed with the task ID, e.g. `T-005: add argument-based tier escalation`.
- Never force-push. Never rewrite main. Never delete a branch that has unmerged work.

## 4. Batch loop (run in order)
For each batch in tasks/BATCHES.md, in order B1 → B17:
1. Confirm every task in the batch has all dependencies Done in tasks/STATUS.md. If not, stop and report.
2. Start each task in the batch in its own worktree. Implement the brief. Add tests for every acceptance box and at least one failure-path test per capability.
3. For each task, run the root checks in its worktree before opening a PR. Paste the summary into the PR.
4. Fill the PR template from tasks/README.md, including the safety checklist. Answer it honestly.
5. Integrator step: merge in dependency order, regenerate the lockfile once, run `eslint .`, `tsc -p tsconfig.json --noEmit`, `vitest run` on main. Fix only breakage caused by the merge. Do not change behaviour to make a test pass.
6. Update tasks/STATUS.md: Done for merged tasks, Ready for newly unblocked tasks.
7. Write tasks/reports/B<N>.md with one row per task: PR, acceptance met (n/m), tests, questions, blockers, and what changed in the integrator-owned files.
8. Continue to the next batch unless a stop condition applies.

## 5. Stop conditions (stop and wait for Claude's review)
- **Phase gate reached.** The gates are: after B5 (gate 0), B8 (gate 1), B10 (gate 2), B12 (gate 3), B15 (gate 4), B17 (gate 5). At a gate, run the phase's gate checks from its README, write tasks/reports/gate-<N>.md with the evidence (commands, output summary, demo steps), and stop. Do not start the next phase's batches until Claude records the gate as passed in tasks/STATUS.md.
- **Blocker.** A dependency fails and cannot be fixed within its own brief. Write tasks/reports/BLOCKED-<T-XXX>.md and continue with any batch-independent tasks.
- **Spec conflict.** Two briefs or an ADR contradict each other. Write it up under Questions and stop that task only.
- **Safety failure.** Any test showing a tier-3 action runs without confirmation, a tainted value reaches a tier ≥2 argument, a secret appears in a log or ledger, or the kill switch fails. Stop everything and write tasks/reports/SAFETY-<T-XXX>.md. This is never a "fix later" item.

## 6. Quality bar
- A green build is required, but it is not sufficient. Each acceptance box must map to a named test or a documented manual check.
- Do not add a capability, tier, rung or field that is not in a brief or in packages/capability-spec.
- Do not add a silent fallback. If a capability cannot do something, return E_UNSUPPORTED with an explanation.
- Comments explain why a constraint exists, not what the code does. Match the surrounding file's density.
- Keep PRs to one task each. No drive-by refactors.

## 7. Output
After each batch, post a short status: batch id, tasks merged, gate status, and the path of the batch report. After each gate, stop and post the gate report path. Do not paste large logs; link files.

Start now at batch B1 (T-001, T-003, T-012, T-014).
```

## Quick reference

| Batch | Tasks | Gate after |
|---|---|---|
| B1 | T-001, T-003, T-012, T-014 | |
| B2 | T-002, T-004, T-005, T-006 | |
| B3 | T-007, T-009, T-010, T-011 | |
| B4 | T-008 | |
| B5 | T-013, T-015 | **Gate 0** |
| B6 | T-100, T-110, T-111, T-112, T-113, T-120 | |
| B7a | T-101, T-102, T-103, T-104, T-105, T-130 | |
| B7b | T-121, T-122, T-123, T-124, T-125 | |
| B8 | T-131, T-132 | **Gate 1** |
| B9 | T-200, T-210, T-220, T-221, T-222, T-230, T-232 | |
| B10 | T-201, T-202, T-211, T-212, T-213, T-231 | **Gate 2** |
| B11 | T-300, T-301, T-303, T-305, T-306 | |
| B12 | T-302, T-304 | **Gate 3** |
| B13 | T-400, T-410 | |
| B14 | T-401, T-402 | |
| B15 | T-411 | **Gate 4** |
| B16 | T-500, T-502 | |
| B17 | T-501, T-503, T-504 | **Gate 5** |
