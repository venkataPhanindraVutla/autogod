# B16 builder rules (safety fix, ADR-0011)

Follow `AGENTS.md`, `.cursor/rules/*.mdc` and the B12–B15 rules; this file wins where they differ.

## Order
1. **T-024** goes first and alone: contract, kit, harness, plus minimal comms-journal and shell-cache changes.
2. **T-025** follows once T-024 merges: the tools.

No other task runs until both merge.

## Authorised contract edit
T-024 may edit `packages/capability-spec/src/contract.ts`, exactly as ADR-0011 specifies. Any other contract change must be reported, not made.

## Authorised contract edit (T-025)
T-025 may add `resend` to `ESCALATION_TRIGGERS`, and nothing else in the contract.

## Safety
- **Reproductions.** The exploits from the review must be reproduced as failing tests first, then fixed. The proof-of-concept scripts live in the session scratchpad and are not part of the repo; recreate their scenarios as tests under temp directories.
- **Disposable paths only.** Tests never delete or touch paths outside temp directories. A test for a destructive command uses a temp "outside" directory created by the test.
- **No weaker invariant.** Nothing may lower a tier or relax a confirmation to make an existing test pass. Update the test instead, and say why in the report.
- **Git.** Never use `git stash`. Commit on your own branch only; do not merge.

## Toolchain
Same as B15: macOS `SDKROOT` set to SDK 26; Docker for `pnpm test:linux`. Both suites must be green.
