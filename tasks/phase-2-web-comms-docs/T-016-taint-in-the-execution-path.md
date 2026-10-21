# T-016 Taint in the execution path

| Field | Value |
|---|---|
| Phase | Phase 2 (safety, runs first in B10) |
| Depends on | T-007, T-010, T-013 (Done) |
| Target path | `packages/harness/src/executor`, `packages/harness/src/taint`, `packages/harness/demo` |
| Size | M |

## Why
T-232 proved the taint gate works (33 injection cases, 0 executed) but found that nothing calls it during a real run: `runGraph` has no taint input. Untrusted text from an email or web page could reach a tier ≥2 tool argument with no check.

## Goal
Every node `runGraph` executes passes the taint gate before the tool call, using provenance from earlier node results.

## Requirements
1. Tool results whose content is untrusted (`untrusted: true`, `source: web_page | email | document | tool_output`, or any capability whose results are untrusted by declaration) are registered with the taint tracker when they arrive.
2. Before each node runs, the executor resolves its arguments' provenance and calls the tracker's `assess`. A tainted value in a tier ≥2 argument raises a confirmation request that names the source; tier 3 cannot be approved by voice. Nothing executes until the confirmation resolves.
3. A value derived from tainted input (copied, concatenated, substring) stays tainted — test string derivation, not only identity.
4. Checkpoints persist taint state so a resumed graph is still gated.
5. The phase-0 demo gains an injection scenario: an untrusted "email" result tries to set a recipient for a tier-2 send; the run stops for confirmation and the ledger shows the source.
6. Wire the evals injection runner (T-232) to `runGraph` as well as `assess`, and report both metrics.

## Acceptance
- [ ] No node with a tainted tier ≥2 argument executes without confirmation (executor test + injection runner through `runGraph`, metric 0).
- [ ] Derived values stay tainted.
- [ ] Taint survives daemon kill and resume.
- [ ] Demo injection scenario stops for confirmation.
