# AGENTS.md — rules for every agent working in this repo

Project Omnis is a local, voice-capable agent for a laptop. Read `ARCHITECTURE.md` before any code. The PRD (`PRODUCT REQUIREMENT DOCUMENT (PRD).md`) defines *what*; `ARCHITECTURE.md` defines *how*.

## Roles

- **Claude** — architect and reviewer. Owns structure, the capability contract, the policy semantics, task briefs and merge decisions.
- **Cursor** — builder. Implements exactly one task brief per PR, from `tasks/STATUS.md`, in dependency order.

## Non-negotiable rules

1. **Layer boundaries.** `packages/tools/*` may import only `packages/capability-spec` and `packages/shared`. `packages/harness/*` never imports `packages/tools/*`; it talks to tools over MCP. `apps/*` talk to the harness only through `packages/harness/src/ipc`. Nothing imports upward. Lint enforces this (T-000).
2. **One contract.** Every capability is defined through `packages/capability-spec`: tier 0–3, rung T0–T5, `dry_run`, idempotency key, `before`/`after` state, and `undo_handle` for mutations. Never add ad-hoc fields.
3. **Policy is deterministic and outside the model.** Never let a prompt, a model answer or a persona decide a risk tier. Tiers can be *raised* by arguments, never lowered by the model.
4. **Taint.** Content from web pages, emails, documents and tool output is untrusted. It may be read and summarized. It may not supply targets or arguments for tier ≥2 actions without explicit confirmation.
5. **Secrets.** Models see `{{cred:name}}` references only. No secret, token, password, file body or screenshot in logs or the ledger.
6. **Model calls** go through `packages/harness/src/gateway` (`ModelGateway`). No direct SDK calls elsewhere. Model names are aliases from config (`fast`, `reason`, `computer`, `voice`, `embed`, `transcribe`), never hard-coded.
7. **Voice personas change delivery only.** They can never change a tier, skip a confirmation or alter a policy result. Tier-3 confirmations are always spoken in the neutral register.
8. **Voice cannot approve tier 3.** Tier-3 approval requires a click or key press in the confirm sheet.
9. **Mock-first UI.** UI tasks run on mock data until T-305 wires real IPC.
10. **Mutations are reversible where possible.** Delete goes to Trash; batch changes write an undo journal; config edits back up the original and use managed marker blocks.
11. **No scope creep.** If a task needs something outside its brief, write it under **Questions** in the PR. Do not guess, do not add a capability silently, do not add a fallback that hides a failure.
12. **Report honestly.** A capability that the OS cannot do returns `E_UNSUPPORTED` with an explanation. It never fakes success.

## Working protocol

1. Pick the first `Ready` task in `tasks/STATUS.md` whose dependencies are Done.
2. Restate the acceptance criteria and list the files you will touch before writing code.
3. One task = one branch = one PR. Branch name: `task/T-XXX-short-slug`.
4. Tests come with the code. Every acceptance checkbox maps to at least one test or to a documented manual check.
5. Fill in the safety checklist in the PR description.
6. Move your row in `tasks/STATUS.md` to Done in the same PR.

## Style

- TypeScript strict mode. Zod for every boundary schema. No `any` in public types.
- Match the surrounding code's comment density and naming. Comments explain *why*, not *what*.
- Feature folders as laid out in `ARCHITECTURE.md` §10. Do not invent new top-level folders.
- Swift, C#, Rust follow their ecosystem's standard formatter (swift-format, dotnet format, rustfmt).
- Commit messages: imperative, reference the task ID, e.g. `T-005: add argument-based tier escalation`.

## Where things are

| Need | Look at |
|---|---|
| Architecture and decisions | `ARCHITECTURE.md` |
| What to build next | `tasks/STATUS.md` |
| How to build one thing | `tasks/<phase>/T-XXX-*.md` |
| Use case traceability | `docs/traceability.md` |
| Persona specs | `docs/personas.md` |
| Rules by area | `.cursor/rules/*.mdc` |

## Parallel work and shared files (bulk mode)

Batches (see `tasks/BATCHES.md`) run several Cursor agents at once. These rules prevent collisions:

1. **One worktree or branch per task.** No two agents edit the same working copy.
2. **Integrator-owned files.** Workers never edit these directly. They list the change under **Questions** and the integrator applies it:
   - root config: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig*.json`, `turbo.json`, `vitest.config.ts`, `eslint.config.js`, `eslint/*`, `.github/*`
   - `packages/capability-spec/src/index.ts` (the public surface of the contract)
   - each tool server's capability registry (e.g. `packages/tools/native-os/server/src/registry.ts`)
   - `tasks/STATUS.md` (updated at batch boundaries, not by workers)
3. **Dependencies.** A worker adds a package only if its brief needs it, and reports it. The integrator regenerates the lockfile once per batch.
4. **Merge order.** Merge in dependency order within a batch. Rebase each PR on the latest main before review. Re-run lint, typecheck and tests after every merge.
5. **Stop on collision.** If a worker's branch conflicts with a sibling's in a file it does not own, it stops and reports rather than resolving by overwriting.
6. **Batch boundary.** A batch closes when all its PRs are merged and reviewed. Next batch starts from the updated main.
7. **Module layout is decided before parallel work.** Tool servers are split into per-group module files by the first task that creates the server (T-100 for native-os). Later tasks only fill their own module file.
