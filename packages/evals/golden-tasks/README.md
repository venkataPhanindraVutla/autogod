# `packages/evals/golden-tasks`

**Responsibility:** Golden-task format and graph scorer. One sample task ships with T-015. Per-use-case suites are T-132.

A golden task is phrasing variants plus a task graph. Each node carries a capability from `packages/capability-spec` (tier, rungs, `dry_run`, idempotency key, escalation). The scorer compares an observed graph, read-back `after` values, and a policy decision. Policy violations fail the score. There is no warning result.

**Owning tasks:** T-015 (format and scorer), T-132 (phase-1 suites)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. The scorer does not import harness or tools. Evals as a whole may import only the harness public entry points `taint`, `policy` and `executor` (used by the injection-set runner), never `packages/tools`.

## Phase 1

`fixtures/phase-1/tasks` is one JSON file per phase-1 use case (53). The task `id` is the UC id in lower case (`uc-sys-001`), and the file also names the UC. `fixtures/phase-1/runs` is the matching observed graph, read-back, and policy decision. `loadGoldenTasks` reads one directory and does not recurse, so the T-015 samples stay in `fixtures/tasks`.

A case is passing only when `scoreGoldenTask` returns `passed: true` with an empty `failures` list. A policy error code fails the score.

UC-SYS-005 and UC-SYS-021 are ADR-0001 limits. Those runs pass when the read-back `error` is `E_UNSUPPORTED` with the ADR explanation (per-app audio: except browser media and scriptable apps; Spaces: keyboard-shortcut emulation only, grade C). The policy decision on those runs has no error code. Putting `E_UNSUPPORTED` on the policy decision fails the score.

Golden capability ids must exist in tool code: `src/phase1-alignment.test.ts` checks each id and tier against the tool source, and a phase-1 traceability row is `Done` only when its golden task passes that check.

No phase-1 node uses rung T5. `files.convert.doc` lists `T0, T2` because LibreOffice headless is rung T2.

## Phase 2 (T-232)

`fixtures/phase-2/tasks` holds the composite tasks `uc-cmp-002` (expense receipt audit) and `uc-cmp-004` (feature to PR). Each has phrasing variants, a multi-node graph with `depends_on`, expected tiers, postconditions, and a review step before every outbound node: `comms.message.draft` precedes `comms.message.send`, and a dry-run preview precedes `dev.git.push` and the PR submit. The outbound node carries the precondition `review_approved: true`.

`pending_capabilities` lists node capability ids whose tool code is still being built (browser, comms, docs). `src/test-support/alignment.ts` treats them as expected-missing: a pending id is reported, never counts as aligned (`aligned` is false while any is pending), and a pending id that has landed in tool code is reported `stalePending` and fails `phase2-alignment.test.ts`, so the task is updated when the capability merges. Non-pending ids are checked against tool code for presence and tier like phase 1.

Pending ids are planned names from `docs/traceability.md`. Their tier and rungs here are the task's expectation, not tool code: check them against the capability when it lands.

Nodes use the merged capability ids, with tier, rungs and escalation from tool code (browser.page.download carries `payment_or_purchase`; ref actions carry `page_url` and `action_label`). Two ids are still pending: `comms.message.draft` (T-211) and `dev.git.pr_create` (the gh pull request tool; no such capability exists in `packages/tools/dev-infra/git`, so CMP-004 `pr-submit` is modelled as tier 2 and pending, not as a browser click). `alignment` finds a tier through `id:`/`tier:`, `cap('id', N)`, a local factory called with the id first, or a single file tier.
