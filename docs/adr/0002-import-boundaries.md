# ADR-0002 — Import boundary rules (lint)

**Status:** Accepted · **Date:** 2026-10-20 · **Owner:** Claude (architect) · **Enforced by:** `eslint/layer-boundaries.js`

## Context
`AGENTS.md` says apps reach the harness only through IPC and tools import only the contract and shared layers. Two cases were not covered: the UI needs contract types to render results, and tool servers need to share code within the same server.

## Decisions
1. **Apps may import `@omnis/capability-spec` and `@omnis/shared`.** Both are pure contract and utility layers with no harness behaviour. Apps still may not import `packages/harness` (except its `ipc` folder), `packages/tools`, or another app.
2. **A tool may import its own server directory.** Example: `packages/tools/native-os/server/src/groups/audio.ts` may import `registry.ts`. A tool may still not import another tool.
3. **Dynamic imports must be static strings** inside policed layers, so the lint can see every crossing.

## Consequences
- The rule's test suite covers both exceptions (27 cases in `eslint/layer-boundaries.test.ts`).
- Any further exception needs a new ADR, not a silent edit to the rule.

## Amendment (2026-10-20): test files are exempt

Test files (`*.test.ts` and similar) never ship, so their imports of `vitest`, `node:fs` and `node:path` are not product boundaries. The rule skips them. This removed three `eslint-disable` comments from `packages/capability-spec/src/contract.test.ts`. Production files stay fully policed.
