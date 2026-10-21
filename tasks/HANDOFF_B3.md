# Handoff — B3 for Cursor (subagent-driven)

Paste the block below into Cursor. Cursor is the orchestrator. It spawns one subagent per task, reviews each result, and integrates. Claude reviews the batch report at the end.

```
You are the orchestrator for batch B3 of Project Omnis. Repo: /Users/abcd/Documents/Zoom/autogod (git; integration branch `main` at ba4d4c2 or later). Use the subagent-driven flow: you spawn one subagent per task, you review every result, then you integrate. Subagents write code; you do not write task code yourself.

## 0. Read first (you, the orchestrator)
AGENTS.md · ARCHITECTURE.md (§2, §3, §4, §6) · .cursor/rules/*.mdc · tasks/README.md · tasks/BATCHES.md (B3 section) · docs/adr/*.md · tasks/reports/B2.md (what just merged and its conventions).

## 1. Batch B3 (all four are Ready; all four run in parallel)
| Task | Brief | Target path | Size | Depends (all Done) |
|---|---|---|---|---|
| T-007 | tasks/phase-0-foundations/T-007-task-graph-and-durable-executor.md | packages/harness/src/executor | L | T-001, T-005, T-006 |
| T-009 | tasks/phase-0-foundations/T-009-tool-retriever.md | packages/harness/src/retriever | M | T-001, T-004 |
| T-010 | tasks/phase-0-foundations/T-010-taint-tracker.md | packages/harness/src/taint | M | T-005 |
| T-011 | tasks/phase-0-foundations/T-011-credential-broker.md | packages/harness/src/credentials | M | T-002 |

## 2. Worktrees (orchestrator does this before spawning)
For each task: `git worktree add ../wt/B3-T-0XX -b task/T-0XX-<slug>-b3 main`. Do not reuse old worktrees. Do not delete any existing worktree.

## 3. Subagent brief (paste this to each subagent, with its task filled in)
```
You are a builder for Project Omnis, working on ONE task in worktree /Users/abcd/Documents/Zoom/wt/B3-T-0XX (branch task/T-0XX-<slug>-b3). Work only there.

Read: AGENTS.md; ARCHITECTURE.md (§2, §3, §4, §6); .cursor/rules/*.mdc; your brief at tasks/<phase>/T-0XX-*.md; packages/capability-spec (the only contract; read it fully); the source of the dependencies named in the brief.

Setup: `pnpm install --frozen-lockfile`.

Build exactly the brief's deliverables in the target path. Acceptance checkboxes are the definition of done; each needs a named test or a documented manual check. Include at least one failure-path test per capability.

Hard rules:
- Do NOT edit root config (package.json, pnpm-workspace.yaml, pnpm-lock.yaml, tsconfig*.json, turbo.json, vitest.config.ts, eslint.config.js, eslint/*, .github/*), packages/capability-spec/src/index.ts, tasks/STATUS.md, or any file outside your target path except tests that the brief names.
- Do NOT add npm dependencies. If the brief needs one (for example sqlite-vec), define an interface, implement it with an injected fake in tests, and list the package in your report.
- Use only the tiers, rungs, error codes and triggers in packages/capability-spec. Never invent one.
- Tests use temp directories or fakes. No real network, no real keychain, no real home directory.
- Secrets never appear in logs, errors or the ledger.
- harness never imports packages/tools. tools never import harness.

Checks before commit: `pnpm lint`, `pnpm typecheck`, `pnpm test`. If pnpm misbehaves, use ./node_modules/.bin/eslint ., ./node_modules/.bin/tsc -p tsconfig.json --noEmit, ./node_modules/.bin/vitest run.

Commit on your branch: "T-0XX: <what you built>". Do not merge. Do not push.

If the brief is ambiguous in a way that changes behaviour, or the contract lacks something you need, STOP and report it. Do not guess.

Final report (under 25 lines): branch, commit sha, acceptance n/m with test names, check results, dependency needs, questions.
```

## 4. Orchestrator review (you, for each subagent result)
Do two passes before you accept a branch:
1. **Spec pass.** Every acceptance box has a named test that actually asserts it. Open the test; do not trust the report.
2. **Safety pass.**
   - Nothing lowers a tier; escalation only raises.
   - Tier 3 is never approvable by voice.
   - No model call bypasses the gateway.
   - No secret, file body or screenshot reaches a log, error or ledger.
   - Tainted input cannot supply a tier ≥2 argument without confirmation (T-010).
   - No import from packages/tools in harness.
3. **Quality pass.** No drive-by changes outside the target path; comments explain why; no silent fallbacks.

Reject and send back with the exact failing check if any pass fails.

## 5. Integrate (you)
Merge in this order: T-011, T-010, T-009, T-007. Each merge:
1. Rebase the branch on the latest main.
2. If a dependency was added, add it once on main and regenerate `pnpm-lock.yaml` once for the batch, not per branch.
3. Run `pnpm lint`, `pnpm typecheck`, `pnpm test` on main. All must pass before the next merge.
4. Update `tasks/STATUS.md`: Done for the merged task, and Ready for newly unblocked tasks (T-008 becomes Ready when T-004 and T-007 are Done).

## 6. Batch report
Write `tasks/reports/B3.md` in the same format as B2: one row per task with branch, commit, acceptance n/m with test names, check results, dependencies added, questions, blockers, and the safety checklist. Then stop and post the report path.

## 7. Stop conditions
- A subagent reports an ambiguous brief or a missing contract capability: stop that task, record it in the report, and continue with the others.
- A safety pass fails and the fix is not obvious: stop the batch and write tasks/reports/SAFETY-<T-0XX>.md.
- A root check fails on main after a merge: fix it on main only if the breakage is from the merge; otherwise send the branch back.

## 8. Known follow-up (do not fix in B3)
The ledger accepts `approver: voice` at any tier. Policy blocks voice approval of tier 3, but the ledger does not enforce it as a second check. Leave ledger code unchanged in B3; Claude will decide the fix.

Start now: create the four worktrees, spawn the four subagents in parallel, and report when all four results are in.
```
