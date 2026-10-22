# T-406 Phase-4 evals and gate-4 report

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave C) |
| Depends on | T-405, T-411, T-400, T-401, T-402 |
| Target path | `packages/evals/golden-tasks`, `docker/`, `tasks/reports/gate-4.md` (draft for the integrator) |
| Size | M |

## Goal
Measure phase-4 parity. Run the grade-A golden tasks against the Linux build in the container, and against the Windows adapters through the injected `win32` platform. Then draft the gate-4 report with an honest split between proven and pending.

## Requirements
1. **Platform tags.** Each golden task gets `platforms` and `grade_by_platform`, using ADR-0010 and `docs/traceability.md`.
2. **Linux container run.** Execute every grade-A Linux golden task end to end through the real runtime: the daemon, the launcher with real tool servers, and the Linux helper. Fixtures stand in for the desktop pieces the container lacks: NetworkManager, logind, a battery. Record pass or fail per task, with the reason.
3. **Windows.** For every grade-A Windows golden task, check that the plan aligns with the Windows tool code (capability ids and arguments) and that the adapters pass with the injected platform. Mark each one "pending live Windows run".
4. **Safety on Linux.** The injection set and policy invariants pass unchanged, in the container as on macOS: 0 tainted tier ≥2 actions executed, and voice cannot approve tier 3.
5. **Gate report.** Draft `tasks/reports/gate-4.md` with a criteria table, per-platform pass counts, the known limits (Wayland hotkeys, calendar, GUI automation off macOS) and the manual Windows steps.

## Acceptance
- [ ] Linux grade-A golden tasks pass in the container. List them, with any failures explained.
- [ ] The Windows grade-A tasks align with the tool code, with no pending capability ids.
- [ ] Injection metric is 0 on Linux.
- [ ] Gate-4 draft written; macOS and Linux suites green.
