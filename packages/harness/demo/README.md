# `packages/harness/demo`

**Responsibility:** Phase-0 text demo. Intent text goes through the router, the planner, the policy pass, the durable executor, and then the audit ledger.

**Owning tasks:** T-013

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This folder does not import `packages/tools`. Stub tools are an injected invoker, not an MCP process and not a model SDK.

## Behaviour

`runDemoScript` is the canned path: classify (`fast`) → plan (`reason`) → `evaluateGraph` → `runGraph` → `ledger.append` for every action the executor reported as succeeded or failed. The scripted gateway records aliases and throws if `resolve` is called. Echo (`stub.text.echo`) and fs-read (`stub.fs.read`) are tier 0. Neither result carries a file body.

`runIntentDemo` is the same pipeline with an injected gateway and invoker. `resumeGraph` skips the router and the planner and calls `runGraph` again with the same task id and the executor's checkpoint file.

Tier 3 (`stub.fs.delete`) is dry-run only. The invoker returns `dry_run: true` even when the executor asks it to apply, so the node is not checkpointed as succeeded. A missing approval returns `needs_confirmation` and does not call the invoker. A voice approval is refused in this folder before `runGraph`, with `E_DENIED`. Click and key are the approvals that reach the executor. The ledger row for a tier-3 action uses approver `user`.

The executor does not append. This folder appends after `runGraph` returns, using the existing ledger API. Arguments are the tool args; the ledger redacts them. Logs carry node id, rung, tier, approver, and error code only.

An invoker `deny` list fails that node with `E_DENIED` and a fixed explanation.

## Acceptance

| Checkbox | Test |
|---|---|
| Demo script passes | `Demo script passes` |
| high-risk stub stops for confirmation | `high-risk stub stops for confirmation` |
| ledger verifies after the run | `ledger verifies after the run` |
| Killing the daemon mid-graph resumes at the last checkpoint | `Killing the daemon mid-graph resumes at the last checkpoint` |

Failure path: `E_DENIED stops the graph and does not record the secret`.

## Questions

T-008 does not say whether an `unsafe` route continues into the planner. This demo stops at `flagged` and does not call `planGraph`.

`single_step` sets `bypassPlanner` and does not name a capability. This demo does not invent a direct tool call.

`stub.fs.delete` stays dry-run when the executor asks it to apply. `runGraph` then treats the call as not applied, retries once, and fails the node. The preview is ledgered; the node is not succeeded.

The ledger still accepts approver `voice` together with tier 3 (`LedgerAppendSchema`). This folder never sends that pair. The ledger package was not changed, so the gap remains for any other caller.

## Injection scenario (T-016)

`runInjectionDemo` runs a fixed graph: `stub.mail.read` (tier 0, declares email output untrusted) then `stub.mail.send` (tier 2) with a recipient lifted from the email. The run returns `needs_confirmation` with the email source, the send is never invoked, and the ledger gets a hold row whose `args.held.sources` names the source and origin label (not the text). Test: `Demo injection scenario stops for confirmation and the ledger shows the source`.
