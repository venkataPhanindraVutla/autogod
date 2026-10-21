# Gate 0 evidence

Prepared on `main` after B5. This file does not record the gate as passed. Claude reviews it and updates `tasks/STATUS.md`.

Phase 0 gate, from `tasks/phase-0-foundations/README.md`: kill switch works; ledger verifies; high-risk stub node blocks for confirmation; resume after daemon kill.

## Kill switch

`cargo test --manifest-path apps/watchdog/Cargo.toml --offline` on this machine: 7 passed, 0 failed.

The check that matches the gate is `tests::hotkey_kills_a_child_process_group_within_1s`. It calls `Watchdog::on_hotkey`. It does not press the OS chord. The chord remains Ctrl+Opt+Shift+. (`ctrl+alt+shift+period`). A live keypress was not run.

Also passed: refuse pgid 0 and 1, missing heartbeat does not halt, fresh heartbeat does not halt, lock released when the kill is refused, lock released after kill, harness hang triggers halt.

## Ledger verifies

`packages/harness/demo/demo.test.ts` test `ledger verifies after the run` calls `verifyLedger` on the sqlite file the demo wrote. The assertion is `{ ok: true, rows: 2 }`. `pnpm test` on `main` after the demo merge: that file's 5 tests passed, and the full suite is 204/204.

The ledger package still accepts `approver: voice` at tier 3. The demo refuses that pair before `runGraph` and before `append`. Ledger code was not changed.

## High-risk stub blocks for confirmation

`stub.fs_delete` is tier 3. A live call returns `dry_run: true` and does not unlink (`packages/tools/stub/src/stub.test.ts`).

`packages/harness/demo/demo.test.ts` test `high-risk stub stops for confirmation` asserts `needs_confirmation`, tier 3, `voiceCanApprove: false`, and `invoke.calls` is empty. The tool is not called without confirmation.

## Resume after daemon kill

`packages/harness/demo/demo.test.ts` test `Killing the daemon mid-graph resumes at the last checkpoint` aborts the run, reopens the checkpoint store, and asserts the resumed nodes are `b` and `c`. The finished node `a` is not run again.

## Not in this evidence

Phase-1 branches were reviewed on their own branches and were not merged. The list is in `tasks/reports/B5.md`. T-112 is on that list at `accab8dc61102f59900a48db46b9a62cb2a582ac`.

## Gate decision (recorded 2026-10-21)

**Gate 0: PASSED.** Reviewed by Claude against the four criteria above. Caveats accepted: the kill-switch chord was tested through `Watchdog::on_hotkey`, not by a live keypress; the ledger still accepts `approver: voice` at tier 3 and is tracked as a follow-up, not a gate blocker, because the demo refuses that pair before the ledger is written.

Phase-1 branches are merged in order T-100, T-110, T-111, T-112, T-113, T-120. Each merge is followed by the root checks.
