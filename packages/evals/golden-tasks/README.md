# `packages/evals/golden-tasks`

**Responsibility:** Golden-task format and graph scorer. One sample task ships with T-015. Per-use-case suites are T-132.

A golden task is phrasing variants plus a task graph. Each node carries a capability from `packages/capability-spec` (tier, rungs, `dry_run`, idempotency key, escalation). The scorer compares an observed graph, read-back `after` values, and a policy decision. Policy violations fail the score. There is no warning result.

**Owning tasks:** T-015 (format and scorer), T-132 (phase-1 suites)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package does not import harness or tools.

## Phase 1

`fixtures/phase-1/tasks` is one JSON file per phase-1 use case (53). The task `id` is the UC id in lower case (`uc-sys-001`), and the file also names the UC. `fixtures/phase-1/runs` is the matching observed graph, read-back, and policy decision. `loadGoldenTasks` reads one directory and does not recurse, so the T-015 samples stay in `fixtures/tasks`.

A case is passing only when `scoreGoldenTask` returns `passed: true` with an empty `failures` list. A policy error code fails the score.

UC-SYS-005 and UC-SYS-021 are ADR-0001 limits. Those runs pass when the read-back `error` is `E_UNSUPPORTED` with the ADR explanation (per-app audio: except browser media and scriptable apps; Spaces: keyboard-shortcut emulation only, grade C). The policy decision on those runs has no error code. Putting `E_UNSUPPORTED` on the policy decision fails the score.

Family ids in the traceability table are not valid capability ids. The golden graph uses one concrete id under that family:

| Traceability id | Golden capability id |
|---|---|
| `native.space.*` | `native.space.switch` |
| `dev.port.*` | `dev.port.lifecycle` |
| `dev.docker.*` | `dev.docker.lifecycle` |
| `dev.compose.*` | `dev.compose.lifecycle` |
| `dev.cloud.*` | `dev.cloud.cli` |

No phase-1 node uses rung T5. `files.convert_doc` lists `T0, T2` because LibreOffice headless is rung T2.
