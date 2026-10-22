# T-303 Recipes

| Field | Value |
|---|---|
| Phase | Phase 3 (wave A) |
| Depends on | T-007, T-009, T-016 |
| Target path | `packages/harness/src/recipes` |
| Size | M |

## Goal
A successful task graph becomes a parameterised, versioned recipe that later replays without the planner, and falls back to planning when it drifts.

## Requirements
1. **Record:** after a task finishes with every postcondition verified, store `{name, request examples, graph template, params, capability contract hashes, app versions if known, version, created_at}` in SQLite (per-user runtime dir). Recording is opt-in per task ("save as recipe") through a function the runtime (T-020) calls.
2. **Parameterise:** literals in node args that came from the request text become params with types; tainted literals (T-016 provenance) must become params or recording is refused; secrets never appear (only `{{cred:...}}`). Constants stay constants.
3. **Match and fill:** `matchRecipe(request)` returns a recipe and filled params using the retriever-style embedding search plus a `fast`-alias structured call to extract params; below a threshold, no match.
4. **Replay:** a match yields a graph directly (planner skipped), which still goes through `evaluateGraph`, the taint gate and the executor exactly like a planned graph. A recipe can never lower a tier or drop a confirmation (test).
5. **Drift:** before replay, compare stored contract hashes to the live capability contracts (via the launcher's listing); a mismatch, or a postcondition failure during replay, marks the recipe `stale`, records why, and falls back to planning for this request. Stale recipes are not matched until re-recorded.
6. **Versioning:** re-recording the same name increments the version; replay uses the latest non-stale version; history is kept.
7. Export `beforePlan(request)` for the runtime hook (T-020 calls it; a no-op default exists there).

## Acceptance
- [ ] Replay skips the planner (test with a planner that throws if called).
- [ ] Drift (contract hash change, postcondition failure) marks stale and falls back to planning (tests).
- [ ] Tainted literals cannot become recipe constants (test).
- [ ] Replay keeps every confirmation and tier (test).
- [ ] Lint, typecheck, full suite pass.
