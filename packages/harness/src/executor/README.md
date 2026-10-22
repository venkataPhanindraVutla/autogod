# `packages/harness/src/executor`

**Responsibility:** Durable task-graph state machine: checkpoints, parallelism, observe and verify.

**Owning tasks:** T-007

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`runGraph` parses a typed DAG, runs `evaluateGraph` on every node, and only then calls the injected tool invoker. Tiers come from the policy engine. `risk_tier` is applied only when it is higher. Arguments and a lower `risk_tier` cannot lower a tier.

A node is checkpointed in SQLite (`node:sqlite`) after it succeeds. Args, `before`, `after`, and error text are not written. Resume loads that file and skips succeeded nodes. An aborted run leaves the in-flight node uncheckpointed, so the next `runGraph` with the same task id retries it with the same idempotency key.

Independent ready nodes run in one wave. Rungs `T4` and `T5` take a shared lock for the tool call so GUI focus is not shared. Execution starts at the lowest declared rung. `rung_preference` does not skip a lower one.

Per rung, a retryable failure (`postcondition` mismatch, `precondition` mismatch, `E_TIMEOUT`, or a real call that comes back `dry_run`) sleeps once and tries the same rung again, then climbs. `E_UNSUPPORTED` climbs without that same-rung retry. `E_DENIED` and `E_PARTIAL` call the re-plan hook without another attempt. The hook receives completed ids and the remaining ids only. One replacement graph is run (`maxReplans` defaults to 1). `backoffMs` defaults to 0.

A postcondition whose field is absent from `after` cannot be evaluated: the node is recorded `succeeded` with an `executor.node.postcondition_unverified` log line (field name only) and is not retried. A present field with a different value fails as above.

Observe is the tool result: precondition reads `before` from a `dry_run` call, postcondition reads `after` from the apply. There is no second capability and no model call. `rollback` is stored on the node and not invoked.

Tier 3 missing approval returns `needs_confirmation` and runs nothing. A voice approval of an initial tier-3 node throws before any call. A `T5` attempt raises the tier by one, capped at 3, for that call only. The raised tier uses the same rule as policy: tier 2 asks when `tier2Mode` is `ask` (click, key, or voice) and otherwise notifies, then the call proceeds; tier 3 confirms and voice cannot approve. A node waiting on that confirmation is not checkpointed as succeeded.

Logs go through `createLogger` and carry node id, rung, tier, reason, and error code only.

## Taint (T-016)

`runGraph` owns a taint tracker (`fragments: true`). A result is untrusted when the capability declares `untrusted_output`, the result carries `untrusted: { source }`, or (legacy) result data holds `untrusted: true` (a sibling `source` string picks the origin; default `tool_output`). Its `before`/`after` strings are tagged and the fingerprint is checkpointed in `taint_checkpoint` (hashes and origin only, never the text) before the node is checkpointed, so a resumed run is gated even though the read node is not repeated.

Before every tool call (dry-run reads included) a node whose effective tier is 2 or higher is assessed. A tainted argument returns `needs_confirmation` with `sources` (`email`, `chat`, `web_page`, `document`, `tool_output`, plus id and origin label) and runs nothing. An approval releases it only when it echoes every source id as `taintIds` and the method covers the tier: an approval given before the taint was seen does not. Tier 3 still rejects voice. Tier 0 and 1 arguments are not held. When a node needs both a tier confirmation and the taint hold, and the taint is already known (an untrusted input that came with the request, or a checkpoint from an earlier run), the first `needs_confirmation` carries `sources` and one approval echoing them releases both (T-023a). Taint that appears only after a read has run still holds at that node, as before.

Matching (see `taint/fingerprint.ts`): a shared run of at least 8 normalized characters (case, whitespace and zero-width characters folded), or a shared email, URL, host, path, glob/shell token or amount of any length (amounts from 2 digits, compared as numbers). Number arguments are checked too. Not covered: encodings (base64, URL-escaping, translation), paraphrase, and values the planner computes. Unrelated overlap of 8 characters or a common number can over-hold; that fails safe.

Future option: explicit per-argument provenance references in the graph. Text inference stays the backstop for now.

## Acceptance

| Checkbox | Test |
|---|---|
| Killing the daemon mid-graph resumes at the last checkpoint | `Killing the daemon mid-graph resumes at the last checkpoint` |
| failed postcondition retries then calls the re-plan hook | `failed postcondition retries then calls the re-plan hook` |
| independent nodes run concurrently | `independent nodes run concurrently` |

| No node with a tainted tier >= 2 argument executes without confirmation | `No node with a tainted tier >= 2 argument executes without confirmation` (executor/taint.test.ts) and the injection runner through `runGraph` |
| Derived values stay tainted | `Derived values stay tainted: ...` and taint/fragments.test.ts |
| Taint survives daemon kill and resume | `Taint survives daemon kill and resume` |

Failure-path tests: `E_DENIED does not retry and calls the re-plan hook`, `E_PARTIAL calls the re-plan hook without a second apply`, `E_TIMEOUT retries then calls the re-plan hook`, `E_UNSUPPORTED escalates the rung and does not retry the same rung`, `E_UNSUPPORTED with no higher rung calls the re-plan hook once`, `a thrown tool error calls the re-plan hook without echoing the message`, `failed precondition does not act`.

## Grant, reserved keys and idempotency (T-024, ADR-0011)

The harness owns every safety input a tool sees. `runGraph` writes one `Grant` per call (`grant.ts`): the node's final tier, the triggers that raised it, how it was approved (`auto`, `notify`, `click`, `key`, `voice`), the daemon's roots and org domains, and the task and node ids. Tier 3 is only ever granted for a click or a key; voice never produces a tier-3 grant.

- **Reserved keys.** A node whose args carry any of `RESERVED_ARG_KEYS` is failed with `E_DENIED` before anything is held or run (the planner already rejects such a plan; this is the second check). Nothing is stripped.
- **Per-call key.** `idempotencyKeyFor` is `sha256(task, node, args, granted tier)`: the same across retry and resume, different across nodes and tasks. The capability's metadata `idempotency_key` only declares that replay is supported.
- **Probe** (`probe.ts`). The runtime dry-runs every mutating node with a tier-0 `auto` grant before the first confirmation. A tool reports its tier in `result.required_tier` and `result.required_triggers`; the node is held to the higher of that and the policy tier (`floors`). A failed probe keeps the policy tier and is noted in the plan preview (`probe_unavailable` in `escalations`).
- **Run-time raise.** An `E_DENIED` that carries a higher `required_tier` (or new triggers) raises the node. Under `notify` a tier-2 raise continues; a tier that asks (tier 3, or tier 2 under `ask`) returns a confirmation with `raised`, and the approval that covered the lower tier does not carry over.
- **Legacy bridge.** `legacyArgsFromGrant` writes `policy`, `roots`, `org_domains` and (tier 3, click or key only) `confirmed` into the arguments of tools whose schema still declares them. It never writes `resend_confirmed` or `bin`. T-025 deletes it.

## Questions

The audit ledger is not appended. The brief's acceptance checks do not name a ledger call, and this task does not modify `packages/harness/src/ledger`. Architecture §4 step 6 seals the ledger at report time.

Taint blocking is T-010; T-016 puts it in the execution path (see Taint below).

No per-task T5 count is specified, so there is no numeric cap. T4/T5 calls are serialized, and T5 still raises the tier by one.

`packages/harness/package.json` was not given an `./executor` export. That file is outside this task's target path.
