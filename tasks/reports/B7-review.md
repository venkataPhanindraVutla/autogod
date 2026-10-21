# B7 / B8 review (Claude)

Reviewed 2026-10-21 against `main` at `458052a`. Each branch was installed with `--frozen-lockfile` and run through `pnpm lint`, `pnpm typecheck`, `pnpm test` in its own worktree.

## Merged

| Task | Branch | Result |
|---|---|---|
| T-131 specialist agents | `task/T-131-specialist-agents-b7r` | Clean. Merged as `6bf7dec`. |
| T-132 phase-1 golden suites | `task/T-132-phase1-golden-suites-b7r` | Clean. Merged as `0290b27`. |

Root checks on `main` after both merges: lint clean, typecheck clean, tests 325/325. One earlier run on the same code failed the T-120 shell timeout test (see finding F1).

## Held — needs fixes before merge

Lint and typecheck passed on every branch. The problems are below.

| ID | Finding | Branches | Owner | Fix |
|---|---|---|---|---|
| F1 | **Flaky test already on main.** `T-120 dev shell > timeout kills the whole group` passes alone (3/3) and fails intermittently under full-suite load. It failed on T-103, T-105, T-123 and once on main. | main (T-120) | Integrator | Make the test deterministic: inject a fake clock or a fake process group, or wait for the group's exit event instead of a fixed delay. Do not add retries. |
| F2 | **Registry skeleton test blocks every native-os group.** `registry.test.ts` asserts the registry is empty (a T-100 skeleton check). Once a group registers tools it fails. Builders correctly left it alone (integrator-owned). | T-101, T-103, T-104, T-105, T-130 | Integrator | Replace the "registers no capabilities" assertion with: every group's `register` is wired, every registered id is unique, and every id matches the brief's capability list. One commit on main before merging lane A. |
| F3 | **T-102 display tools are not wired.** `register()` in `groups/display.ts` is empty on purpose so the old skeleton test stays green. Its 1,138 lines of capabilities are unreachable. | T-102 | Builder | After F2 lands, register the display tools from the group, like T-103 and T-104 do. |
| F4 | **T-122 skips the user's git hooks and fakes the author.** Product commits run `git -c user.email=omnis@example.com -c user.name=Omnis commit --no-verify`. This bypasses the user's pre-commit hooks (including any secret scanner they installed) and attributes their commits to a fake identity. | T-122 | Builder | Use the user's configured git identity; if none is set, return `E_DENIED` with an explanation instead of inventing one. Run hooks. Bound hook runtime with the executor timeout. Tests set identity in the temp repo's local config, not in product code. |
| F5 | **T-125 tests call the real `ripgrep`.** Two acceptance tests spawn `rg`. There is no `rg` binary on PATH for child processes here, so they fail. Tests must not depend on host binaries. | T-125 | Builder | Inject a fake search executor in those two tests. Keep one opt-in integration test that skips with a stated reason when `rg` is absent. |
| F6 | **New workspaces missing from the lockfile.** `packages/tools/dev-infra/git` (T-122) and `packages/tools/dev-infra/cloud` (T-124) are not in `pnpm-lock.yaml`, so frozen install fails. | T-122, T-124 | Integrator | Regenerate the lockfile once on main for lane B (`pnpm install --lockfile-only`), commit, then rebase the branches. |
| F7 | **T-121 left an uncommitted lockfile edit** in its worktree. | T-121 | Builder | Discard it; the integrator regenerates the lockfile once (F6). |

T-123 and T-124 have no task-specific failures; they fail only through F1 and F6.

## Gate 1 status

Not reachable yet. It needs all 13 phase-1 tasks merged and the evidence in `tasks/phase-1-macos-core/README.md`. 2 of 13 are merged.
