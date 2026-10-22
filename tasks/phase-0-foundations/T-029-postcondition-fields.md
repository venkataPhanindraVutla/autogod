# T-029 Postconditions on fields the tool returns (live-run fix)

| Field | Value |
|---|---|
| Phase | Live-run fix |
| Depends on | T-007, T-008 |
| Target path | `packages/harness/src/planner/plan.ts`, `packages/harness/src/executor/run.ts`, their tests and READMEs |
| Size | S |

## Problem
In the live run on 2026-10-22, "what is my battery level" was planned as `native.power.battery` with the postcondition `{field: "battery_status_available", equals: true}`.
- The tool returned `ok: true` with `percent`, `source` and `charging`.
- The invented field was missing, so `matches()` failed, and the node and the task failed.

Capabilities do not declare their output fields, so the planner guesses them.

## Requirements
1. **Planner (`plan.ts`).**
   - After validation, drop `postcondition` (and `precondition`) from every node whose capability base tier is 0. A read changes nothing to verify.
   - Add one sentence to the planner payload: postconditions are only for state-changing steps; `field` must be a key the tool returns in its `after` state; omit the postcondition when unsure.
   - Keep every other validation as it is.
2. **Executor (`run.ts`).** A postcondition is evaluated in one of three ways:
   - The field is present and the value matches: pass.
   - The field is present and the value differs: fail, exactly as today (retry, rung escalation, re-plan).
   - **The field is absent** from `result.after` (`undefined` at that path): the node is *not* failed, because the check cannot be evaluated. Record it as succeeded, and add a note that the postcondition could not be verified. Use the existing ledger and log pattern, with the field name only and no values, and keep the event payloads as they are. Do not retry.
3. **Tests:**
   - The planner strips conditions from tier-0 nodes and keeps them on tier ≥1 nodes.
   - The executor gives the three outcomes above, and the "absent" case makes exactly one call with no retry.
   - The existing executor, planner and runtime suites stay green.

## Acceptance
- [ ] `pnpm lint`, `pnpm typecheck` and `pnpm test` are green.
- [ ] Live, the integrator checks that "what is my battery level" finishes `succeeded`.
