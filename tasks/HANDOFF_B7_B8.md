# Handoff — phase 1 (B7 and B8) for Cursor, subagent-driven

Paste the block below into Cursor. Cursor is the orchestrator. It spawns one subagent per task, reviews every result, and integrates. Claude reviews the batch reports and gate 1 evidence.

```
You are the orchestrator for batches B7 and B8 of Project Omnis, phase 1 (macOS core). Repo: /Users/abcd/Documents/Zoom/autogod (git; integration branch `main` at 05496c8 or later). Use the subagent-driven flow: you spawn one subagent per task, you review every result, then you integrate. Subagents write code; you do not write task code yourself.

## 0. Read first
AGENTS.md · ARCHITECTURE.md (§2, §3, §4, §6, §7.1, §7.6–7.8; §9) · .cursor/rules/*.mdc · tasks/README.md · tasks/BATCHES.md (phase 1 and gate 1) · tasks/HANDOFF_B3.md section 3 (the subagent brief template) · docs/adr/*.md · tasks/reports/B5.md and gate-0.md (how the phase-0 gate was evidenced) · the merged phase-1 foundations: packages/tools/native-os/server (T-100 bridge and groups/*.ts skeletons), packages/tools/dev-infra/shell (T-120 executor), packages/tools/files-media/* (T-110..T-113).

## 1. Stopped builder state (read, do not reuse, do not delete)
An earlier attempt at these 13 tasks was stopped mid-work. Its worktrees are still on disk as ../wt/B7-T-1xx and their branches are task/T-1xx-*-b7. Their contents are unreviewed and may be partial.
1. For each, run `git -C ../wt/B7-T-1xx status --short` and `git -C ../wt/B7-T-1xx log --oneline main..HEAD`.
2. Write the output to tasks/reports/B7-prior-state.md.
3. Do NOT remove those worktrees or branches. The user decides cleanup.
4. Build in fresh worktrees named ../wt/B7r-T-1xx on branches task/T-1xx-<slug>-b7r, created from main.

## 2. Batch plan (phase 1 remaining)
| Lane | Tasks | Brief | Target | Depends (all Done) |
|---|---|---|---|---|
| A native-os | T-101 audio | tasks/phase-1-macos-core/T-101-native-audio-capabilities.md | packages/tools/native-os/server/src/groups/audio.ts | T-100 |
| A | T-102 display | …/T-102-native-display-capabilities.md | …/groups/display.ts | T-100 |
| A | T-103 connectivity | …/T-103-native-connectivity-capabilities.md | …/groups/connectivity.ts | T-100 |
| A | T-104 power and diagnostics | …/T-104-native-power-and-diagnostics.md | …/groups/power.ts | T-100 |
| A | T-105 apps and windows | …/T-105-native-apps-and-windows.md | …/groups/apps.ts | T-100 |
| A | T-130 utilities | …/T-130-utilities.md | …/groups/utilities.ts | T-100 |
| B dev-infra | T-121 env, runtimes, packages | …/T-121-dev-environment-runtimes-and-packages.md | packages/tools/dev-infra/env/** | T-120 |
| B | T-122 git, gh, secret scan | …/T-122-git-gh-and-secret-scan.md | packages/tools/dev-infra/git/** | T-120 |
| B | T-123 test parsers, ports, HTTP | …/T-123-test-parsers-ports-and-http.md | packages/tools/dev-infra/test/**, dev-infra/http/** | T-120 |
| B | T-124 Docker and cloud CLIs | …/T-124-docker-and-cloud-clis.md | packages/tools/dev-infra/docker/**, dev-infra/cloud/** | T-120 |
| B | T-125 IDE, refactor, Codex worker | …/T-125-ide-refactor-and-codex-worker.md | packages/tools/dev-infra/codex/** and the folders the brief names | T-120 |
| C harness | T-131 specialist agents | tasks/phase-1-macos-core/T-131-specialist-agents-system-files-dev.md | packages/harness/src/agents/** | T-008, T-009 |
| C evals | T-132 phase-1 golden suites | tasks/phase-1-macos-core/T-132-phase-1-golden-suites-and-traceability.md | packages/evals/golden-tasks/**, docs/traceability.md | T-015 |

(If a brief file name differs, glob `tasks/phase-1-macos-core/T-1xx-*.md`. Use the glob, not a guessed name.)

Batching: B7a = lane A (6 tasks). B7b = lane B (5 tasks). B8 = lane C (2 tasks). Start B7a and B7b and B8 together: 13 subagents in parallel, one per task. Gate 1 comes after all of them merge.

Ordering constraint for merges: native-os lane merges T-100's registry consumers in brief order, but they touch disjoint group files, so any order works. Merge lane B before lane C only if T-131 depends on a dev-infra export; otherwise any order.

## 3. Subagent rules (paste to each subagent, with its task filled in)
```
You are a builder for Project Omnis on ONE task in your own worktree: <WORKTREE>, branch <BRANCH>. Work only there.
Read: AGENTS.md; ARCHITECTURE.md (§2, §3, §6 and the §7 section for your domain); .cursor/rules/*.mdc; tasks/README.md; your brief; packages/capability-spec (the only contract; read fully); the merged code your brief names.
Setup: pnpm install --frozen-lockfile.
Build exactly the brief's deliverables in your target path. Each acceptance checkbox needs a named test or a documented manual check. At least one failure-path test per capability.
Hard rules:
- Edit ONLY your target path (plus the Swift files the brief names). Do NOT edit registry.ts, the Swift dispatch table, package.json (dependency-free only), pnpm-lock.yaml, root config, packages/capability-spec/src/index.ts, tasks/STATUS.md. List the exact registration lines you need in your report.
- No new npm dependencies. Fakes at the bridge, OS or executor boundary. Never mutate real audio, display, network, power, processes, git remotes, Docker or cloud state in tests. Temp directories only.
- Tools import only capability-spec, shared, and their own folder. Reuse the T-120 executor through its public export; never copy it.
- Tier, rungs, dry_run, idempotency, before/after, undo_handle and escalation on every capability, from the brief.
- No secret, token, or file body in any log, error or result.
- If `swift` is not installed, skip the Swift build and say so; TypeScript tests must still pass.
Checks before commit: pnpm lint, pnpm typecheck, pnpm test (fallback: ./node_modules/.bin/eslint ., ./node_modules/.bin/tsc -p tsconfig.json --noEmit, ./node_modules/.bin/vitest run).
Commit on your branch: "<TASK-ID>: <what you built>". Do not merge. Do not push.
If the brief is ambiguous in a way that changes behaviour, or the contract lacks something, STOP and report it.
Final report (under 25 lines): branch, commit sha, acceptance n/m with test names, check results, registration lines needed, dependency needs, questions.
```

## 4. Orchestrator review (you, for every subagent result — read the code, not only the report)
1. Spec pass: each acceptance box maps to a test that really asserts it.
2. Safety pass:
   - no tier lowered by an argument;
   - tier-3 actions (shutdown, KILL, force push, prune of volumes, cloud prod mutations, pipe-to-shell installs) require confirmation;
   - dry_run on every mutation;
   - no secret in output;
   - Swift helper never reaches outside its declared operations;
   - no tool imports another tool or the harness.
3. Quality pass: scope is the target path only; comments explain why; no silent fallback (unsupported = E_UNSUPPORTED with explanation).
Send back any branch that fails a pass, with the exact failing check.

## 5. Integrate (you)
Order: lane A (T-100 consumers), then lane B, then lane C.
For each merge:
1. Rebase the branch on the latest main.
2. Apply the integrator-owned registration lines (registry.ts, Swift dispatch table, package.json exports, workspace list) once, in one commit per lane. Regenerate the lockfile once per lane if a dependency was added.
3. Run `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm test` on main. All must pass before the next merge.
4. Update tasks/STATUS.md: mark each merged task Done; mark newly unblocked tasks Ready (T-101…T-105 and T-130 are unblocked by T-100, which is Done; T-121…T-125 by T-120, which is Done; T-131 and T-132 are unblocked now).

Write tasks/reports/B7.md (lanes A and B) and tasks/reports/B8.md (lane C) in the same format as B2 and B3: one row per task with branch, commit, acceptance n/m with test names, checks, registration lines applied, dependencies added, questions, blockers, safety checklist.

## 6. Gate 1 (stop here)
After all 13 tasks are merged and the root checks pass on main, write tasks/reports/gate-1.md with evidence for each criterion in tasks/phase-1-macos-core/README.md:
- at least 25 use cases pass golden suites (list the golden task files and their pass counts);
- no T5 rung is used by any phase-1 capability (grep the rung declarations and the executor's rung usage; show the result);
- documented limits return E_UNSUPPORTED with the explanation from ADR-0001 (per-app audio, virtual desktops);
- the Swift helper builds with `swift build` if the toolchain is present, otherwise say it was not built.
Then stop and post the gate-1 report path. Do not start phase 2. Claude records gate 1 in tasks/STATUS.md.

## 7. Stop conditions
- A subagent reports an ambiguous brief or a missing contract capability: record it, stop that task, continue the others.
- A safety pass fails and the fix is not obvious: stop the batch and write tasks/reports/SAFETY-<TASK-ID>.md.
- A root check fails on main after a merge: fix only breakage caused by the merge; otherwise send the branch back.
- Never force-push. Never rewrite main. Never delete a branch or worktree that has unmerged commits.

## 8. Known follow-ups (record in the report, do not fix in this batch)
- tools/dev-infra/shell carries a local copy of the harness policy matcher (match.ts). Drift risk. Fix in a later task by moving the matcher into packages/shared if the contract allows it.
- Ledger still accepts approver voice at tier 3 (policy blocks it; the ledger does not enforce it).
- The retriever's vector store is in-memory; sqlite-vec is a later dependency task.
- The watchdog hotkey was verified through the code path, not a live keypress.

Start now: run section 1 (record stopped state), create the 13 fresh worktrees, spawn the 13 subagents in parallel, and report when all results are in.
```

## Batch table

| Batch | Lanes | Tasks | Ends with |
|---|---|---|---|
| B7a | A native-os | T-101, T-102, T-103, T-104, T-105, T-130 | merged to main |
| B7b | B dev-infra | T-121, T-122, T-123, T-124, T-125 | merged to main |
| B8 | C harness and evals | T-131, T-132 | merged to main |
| Gate 1 | — | evidence in tasks/reports/gate-1.md | Claude records gate 1 |

Peak concurrency is 13 subagents. The stopped builders' worktrees (../wt/B7-T-1xx) stay on disk until you decide to remove them.
