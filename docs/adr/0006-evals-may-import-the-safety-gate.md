# ADR-0006 — Evals may import the safety gate

**Status:** Accepted · **Date:** 2026-10-21 · Amends ADR-0002

## Context
A gate-2 metric computed from hand-built observations is circular: it only proves the fixtures agree with themselves (the same weakness the phase-1 golden runs had).

## Decision
`packages/evals` may import `capability-spec`, `shared`, other evals code, and the harness **only** through `packages/harness/src/{taint,policy,executor}/index` (or `@omnis/harness/{taint,policy,executor}`). It may never import tools, apps or other harness paths. Enforced by `omnis/layer-boundaries` with tests in `eslint/layer-boundaries.test.ts`.

## Consequences
The injection set runs through the real taint tracker and policy (33 cases, 0 executed at the time of writing). T-016 extends the runner through `runGraph`.
