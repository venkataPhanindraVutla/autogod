# ADR-0003 — Repository baseline and integration branch

**Status:** Accepted · **Date:** 2026-10-20 · **Owner:** Claude (architect)

## Decisions
1. The repo is under git with `main` as the integration branch. The first commit is the planning baseline plus T-000.
2. Parallel batches (`tasks/BATCHES.md`) use one branch per task, `task/T-XXX-slug`, and one git worktree per active task.
3. Only the integrator merges to `main`, after the batch's root checks pass.
4. Root checks, run from `node_modules/.bin` if the local `pnpm` shim is broken: `eslint .`, `tsc -p tsconfig.json --noEmit`, `vitest run`.

## Consequences
- `node_modules/`, `dist/`, `.turbo/`, `coverage/` and `*.tsbuildinfo` are ignored (see `.gitignore`).
- Local pnpm fix is `npm install -g pnpm@12.14.0`, matching CI.
