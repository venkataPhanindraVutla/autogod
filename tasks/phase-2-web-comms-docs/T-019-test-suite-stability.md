# T-019 Test suite stability

| Field | Value |
|---|---|
| Phase | Phase 2 follow-up |
| Depends on | B10 merged |
| Target path | `vitest.config.*`, the flaky tests named below |
| Size | S |

## Why
With about 1,170 tests, many spawning real processes, three tests fail only under full-suite load. A gate needs the suite green twice in a row.

## Requirements
1. `eslint/layer-boundaries.test.ts` "scaffold sources have zero boundary violations": lint only the changed layer roots, or run the whole-repo lint once per file and share the result, so it finishes well under its timeout under load.
2. `files-media/search` "the process runner does not use a shell": the child is killed before exit under load; give it a deterministic wait (exit event, not a timer).
3. `harness/src/launcher` restart-backoff test: measure gaps from launcher-side spawn times (injected clock), not from timestamps the children write.
4. Cap vitest workers for process-heavy packages (e.g. `poolOptions.forks.maxForks` or a per-project `sequence`), and resolve the "Timeout calling onTaskUpdate" worker warning seen during the helper compile.
5. Run the full suite three times in a row; all green except tests skipped by design.

## Acceptance
- [ ] Each named test passes 10 runs under full-suite load (script or loop, report counts).
- [ ] Full suite green three consecutive runs.
- [ ] No test weakened: same assertions, only timing made deterministic.
