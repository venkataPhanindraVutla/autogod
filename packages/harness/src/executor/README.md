# `packages/harness/src/executor`

**Responsibility:** Durable task-graph state machine: checkpoints, parallelism, observe and verify.

**Owning tasks:** T-007

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`runGraph` parses a typed DAG, runs `evaluateGraph` on every node, and only then calls the injected tool invoker. Tiers come from the policy engine. `risk_tier` is applied only when it is higher. Arguments and a lower `risk_tier` cannot lower a tier.

A node is checkpointed in SQLite (`node:sqlite`) after it succeeds. Args, `before`, `after`, and error text are not written. Resume loads that file and skips succeeded nodes. An aborted run leaves the in-flight node uncheckpointed, so the next `runGraph` with the same task id retries it with the same idempotency key.

Independent ready nodes run in one wave. Rungs `T4` and `T5` take a shared lock for the tool call so GUI focus is not shared. Execution starts at the lowest declared rung. `rung_preference` does not skip a lower one.

Per rung, a retryable failure (`postcondition` mismatch, `precondition` mismatch, `E_TIMEOUT`, or a real call that comes back `dry_run`) sleeps once and tries the same rung again, then climbs. `E_UNSUPPORTED` climbs without that same-rung retry. `E_DENIED` and `E_PARTIAL` call the re-plan hook without another attempt. The hook receives completed ids and the remaining ids only. One replacement graph is run (`maxReplans` defaults to 1). `backoffMs` defaults to 0.

Observe is the tool result: precondition reads `before` from a `dry_run` call, postcondition reads `after` from the apply. There is no second capability and no model call. `rollback` is stored on the node and not invoked.

Tier 3 missing approval returns `needs_confirmation` and runs nothing. A voice approval of an initial tier-3 node throws before any call. A `T5` attempt raises the tier by one, capped at 3, for that call only. The raised tier uses the same rule as policy: tier 2 asks when `tier2Mode` is `ask` (click, key, or voice) and otherwise notifies, then the call proceeds; tier 3 confirms and voice cannot approve. A node waiting on that confirmation is not checkpointed as succeeded.

Logs go through `createLogger` and carry node id, rung, tier, reason, and error code only.

## Acceptance

| Checkbox | Test |
|---|---|
| Killing the daemon mid-graph resumes at the last checkpoint | `Killing the daemon mid-graph resumes at the last checkpoint` |
| failed postcondition retries then calls the re-plan hook | `failed postcondition retries then calls the re-plan hook` |
| independent nodes run concurrently | `independent nodes run concurrently` |

Failure-path tests: `E_DENIED does not retry and calls the re-plan hook`, `E_PARTIAL calls the re-plan hook without a second apply`, `E_TIMEOUT retries then calls the re-plan hook`, `E_UNSUPPORTED escalates the rung and does not retry the same rung`, `E_UNSUPPORTED with no higher rung calls the re-plan hook once`, `a thrown tool error calls the re-plan hook without echoing the message`, `failed precondition does not act`.

## Questions

The audit ledger is not appended. The brief's acceptance checks do not name a ledger call, and this task does not modify `packages/harness/src/ledger`. Architecture §4 step 6 seals the ledger at report time.

Taint blocking is T-010. This graph has no taint field.

No per-task T5 count is specified, so there is no numeric cap. T4/T5 calls are serialized, and T5 still raises the tier by one.

`packages/harness/package.json` was not given an `./executor` export. That file is outside this task's target path.
