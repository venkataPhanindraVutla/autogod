# Phase 0 — Foundations

Nothing here touches the OS.

## Phase gate

Kill switch works; ledger verifies; high-risk stub node blocks for confirmation; resume after daemon kill.

Gate is passed only when Claude has reviewed the demo and the eval run output. Next phase's tasks stay Blocked until then.

## Tasks

- [T-000 Monorepo scaffold](T-000-monorepo-scaffold.md) — depends on: —
- [T-001 capability-spec contract](T-001-capability-spec-contract.md) — depends on: T-000
- [T-002 Tool-server kit](T-002-tool-server-kit.md) — depends on: T-001
- [T-003 Harness daemon shell and IPC](T-003-harness-daemon-shell-and-ipc.md) — depends on: T-000
- [T-004 ModelGateway](T-004-modelgateway.md) — depends on: T-003
- [T-005 Policy engine](T-005-policy-engine.md) — depends on: T-001
- [T-006 Audit ledger](T-006-audit-ledger.md) — depends on: T-003
- [T-007 Task graph and durable executor](T-007-task-graph-and-durable-executor.md) — depends on: T-001, T-005, T-006
- [T-008 Intent router and planner](T-008-intent-router-and-planner.md) — depends on: T-004, T-007
- [T-009 Tool retriever](T-009-tool-retriever.md) — depends on: T-001, T-004
- [T-010 Taint tracker](T-010-taint-tracker.md) — depends on: T-005
- [T-011 Credential broker](T-011-credential-broker.md) — depends on: T-002
- [T-012 Watchdog (Rust)](T-012-watchdog-rust.md) — depends on: T-000
- [T-013 Stub tools and end-to-end demo](T-013-stub-tools-and-end-to-end-demo.md) — depends on: T-002, T-003, T-004, T-005, T-006, T-007, T-008
- [T-014 Shell UI skeleton on mocks](T-014-shell-ui-skeleton-on-mocks.md) — depends on: T-000
- [T-015 Evals skeleton](T-015-evals-skeleton.md) — depends on: T-008
