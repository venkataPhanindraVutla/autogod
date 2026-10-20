# Project Omnis (autogod)

A local, voice-capable agent for your laptop. You say or type an outcome; Omnis plans, checks and executes it across the OS, files, browser, communications, documents and dev tools, with deterministic safety controls.

## Start here

| Read | Why |
|---|---|
| `PRODUCT REQUIREMENT DOCUMENT (PRD).md` | What to build (use cases and acceptance) |
| `ARCHITECTURE.md` | How it is built (layers, decisions, tradeoffs) |
| `AGENTS.md` | Rules for every contributor and agent |
| `tasks/README.md` and `tasks/STATUS.md` | The work queue |
| `docs/traceability.md` | Use case to capability to test status |
| `docs/personas.md` | Voice persona catalog spec |

## Roles

Claude is architect and reviewer. Cursor is builder, one task brief per PR.

## Layout

```
apps/            shell (Tauri), watchdog (Rust), browser-extension (MV3)
packages/        capability-spec, shared, harness, tools, persona-catalog, evals
services/        control-plane (phase 5)
tasks/           briefs, status board, phase gates
docs/            adr, traceability, personas
.cursor/rules/   rules applied automatically in Cursor
```

## Develop

Requires Node 22 or newer. Package manager is pnpm (see `packageManager` in `package.json`).

```bash
npm install -g pnpm@12.14.0
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

Node's bundled corepack still launches `bin/pnpm.cjs`. pnpm 12 ships `bin/pnpm.mjs`, so the global install above is the one CI uses too.

`pnpm test` runs from the repo root. CI (`.github/workflows/ci.yml`) runs lint, typecheck, and tests on every push.

Workspace names are `@omnis/capability-spec`, `@omnis/shared`, and `@omnis/harness`. The ESLint rule `omnis/layer-boundaries` enforces the layer rules in `AGENTS.md`: `packages/tools/*` may import only `capability-spec`, `shared`, and its own server directory; `packages/harness/*` never imports `packages/tools/*`; `apps/*` reach the harness only through `packages/harness/src/ipc`; `capability-spec` imports only `zod`; `shared` imports nothing inside the repo.

## Status

T-000 scaffold is in place. Application behavior starts at T-001.
