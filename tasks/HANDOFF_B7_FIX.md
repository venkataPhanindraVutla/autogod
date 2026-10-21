# Handoff — finish phase 1 and reach gate 1 (Cursor, subagent-driven)

Paste the block below into Cursor.

```
You are the orchestrator for the rest of phase 1 of Project Omnis. Repo: /Users/abcd/Documents/Zoom/autogod. main is at 0290b27 or later (T-131 and T-132 are merged). Use the subagent-driven flow: subagents write code, you review and integrate.

Read first: AGENTS.md, .cursor/rules/*.mdc, tasks/HANDOFF_B7_B8.md (sections 3–8 still apply), and tasks/reports/B7-review.md. That review lists findings F1–F7. Fix exactly those, then merge and prepare gate 1.

## Step 1 — integrator fixes on main (you, in order, one commit each)
1. F1: make `T-120 dev shell > timeout kills the whole group` deterministic. Use a fake clock or fake process group, or await the group's exit event. No retries. Run `pnpm test` 5 times in a row; all 5 must pass.
2. F2: replace the "registers no capabilities" check in packages/tools/native-os/server/src/registry.test.ts with: every group's register is wired, registered ids are unique, and every id is one the group's brief defines.
3. F6: run `pnpm install --lockfile-only` once so packages/tools/dev-infra/git and packages/tools/dev-infra/cloud are in pnpm-lock.yaml. Commit the lockfile.
After each commit: `pnpm install --frozen-lockfile && pnpm lint && pnpm typecheck && pnpm test` must pass.

## Step 2 — builder fixes (subagents, in parallel, in the existing worktrees)
Each subagent first rebases its branch on the new main, then fixes only its finding:
- T-102 (../wt/B7r-T-102), F3: register the display tools from groups/display.ts the way T-103 and T-104 do.
- T-122 (../wt/B7r-T-122), F4: remove the hard-coded identity and `--no-verify` from product code. Use the user's configured identity; if none, return E_DENIED with an explanation. Run hooks, bounded by the executor timeout. Tests set the identity in the temp repo's local config.
- T-125 (../wt/B7r-T-125), F5: inject a fake search executor in the two ripgrep acceptance tests. Keep one opt-in integration test that skips with a stated reason when `rg` is absent.
- T-121 (../wt/B7r-T-121), F7: discard the uncommitted lockfile edit.
- T-101, T-103, T-104, T-105, T-123, T-124, T-130: rebase on the new main only. No code changes unless a check fails after the rebase; if one does, report it instead of guessing.

Subagent rules from tasks/HANDOFF_B7_B8.md section 3 apply. Each subagent reports: branch, new commit sha, check results.

## Step 3 — review and merge (you)
Review each branch (spec, safety, quality passes). For T-122, confirm `--no-verify` and any fixed identity are gone from product code. Merge order: lane A (T-101, T-102, T-103, T-104, T-105, T-130), then lane B (T-121, T-122, T-123, T-124, T-125). Run the root checks on main after every merge. Update tasks/STATUS.md and write tasks/reports/B7.md.

## Step 4 — gate 1 evidence (stop after this)
Write tasks/reports/gate-1.md with evidence for each criterion in tasks/phase-1-macos-core/README.md:
- at least 25 use cases pass golden suites (file list and pass counts);
- no phase-1 capability uses rung T5 (show the grep);
- documented limits (per-app audio, virtual desktops) return E_UNSUPPORTED with the ADR-0001 explanation (name the tests);
- `swift build` result for the macOS helper, or a statement that the toolchain is absent.
Then stop and post the gate-1 report path. Do not start phase 2. Claude records gate 1.

Never force-push, never rewrite main, never delete a branch or worktree with unmerged commits.
```
