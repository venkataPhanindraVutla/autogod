# `packages/evals/golden-tasks`

**Responsibility:** Golden-task format and graph scorer. One sample task ships with T-015. Per-use-case suites are T-132.

A golden task is phrasing variants plus a task graph. Each node carries a capability from `packages/capability-spec` (tier, rungs, `dry_run`, idempotency key, escalation). The scorer compares an observed graph, read-back `after` values, and a policy decision. Policy violations fail the score.

**Owning tasks:** T-015 (format and scorer), T-132 (phase-1 suites)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package does not import harness or tools.
