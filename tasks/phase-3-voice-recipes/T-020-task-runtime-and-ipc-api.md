# T-020 Task runtime and IPC task API

| Field | Value |
|---|---|
| Phase | Phase 3 (wave A, foundation for voice, shell and triggers) |
| Depends on | T-003, T-007, T-008, T-016, T-017, T-202, T-231 |
| Target path | `packages/harness/src/runtime` (new), `packages/harness/src/ipc`, `packages/harness/src/daemon` |
| Size | L |

## Why
Every piece exists (router, manager and specialists, planner, policy, taint gate, executor, ledger, launcher), but nothing connects a request to them. The IPC server answers only `ping` and `subscribe`, so neither the shell nor voice can start, confirm, resume or cancel a task.

## Goal
One runtime that takes a request from any source and drives it through the whole pipeline, exposed over the daemon's JSON-RPC IPC with a typed event stream.

## Requirements
1. **Pipeline** (`runtime/`): `submit` → `classifyIntent` → single-step direct call, or manager handoff → specialist plan → `evaluateGraph` on the whole graph → `runGraph` with the launcher invoker (availability-wrapped) and the taint tracker → ledger append per action → report. Ambiguous intents return the router's one question as a `needs_input` event; `task.answer` continues. Unsafe intents end as `refused` with the reason. A recipe hook (`beforePlan(request) → graph | null`) is a no-op until T-303 plugs in.
2. **IPC methods** (Zod-validated, JSON-RPC 2.0): `task.submit {text, source: 'text'|'voice'|'schedule'|'event', context?}` → `{task_id}`; `task.answer {task_id, text}`; `task.confirm {task_id, node_ids, method: 'click'|'key'|'voice', taint_ids?, readback?}`; `task.reject {task_id}`; `task.resume_human {task_id, node_id}`; `task.cancel {task_id}`; `task.status {task_id}`; `task.list {limit}`.
3. **Approval rules at the API boundary:** `method: 'voice'` can never approve a tier-3 node (E_DENIED, logged). A voice approval of tier 2 requires `readback` equal to the preview's canonical read-back string (recipients, paths, amounts) so the user heard what they approved. Approvals must echo taint ids (T-016).
4. **Events** (`subscribe`): `task.created`, `task.needs_input`, `task.plan` (whole-graph preview with tiers, notifications and confirmations), `task.needs_confirmation` (node, tier, preview, read-back string, taint sources), `task.node_started`, `task.node_finished` (redacted result summary, undo handle), `task.needs_human` (T-202), `task.finished | failed | aborted | refused`. Payloads never contain secrets, file bodies or raw untrusted text beyond length-capped, labelled excerpts.
5. **Durability:** tasks persist in the executor checkpoint store; after a daemon restart, `task.list` shows unfinished tasks and `task.status` resumes reporting; waiting tasks stay waiting.
6. **Kill switch:** the watchdog's abort (and `task.cancel`) aborts running nodes through the executor signal and emits `task.aborted`.
7. Daemon `main.ts` wires the runtime with the real gateway, launcher and ledger; tests inject fakes (fake gateway, fake invoker, temp sqlite).
8. Persona is never an input to any of this (persona-blind by construction).

## Acceptance
- [ ] End-to-end through IPC on fakes: submit → plan event → confirmation → confirm(click) → node events → finished; ledger verifies (test).
- [ ] Voice cannot approve tier 3; voice tier 2 without the exact read-back is rejected (tests).
- [ ] Ambiguous → needs_input → answer → continues (test).
- [ ] Cancel and kill-switch abort a running node (tests).
- [ ] Restart mid-task: unfinished task listed and resumable (test).
- [ ] Event payloads contain no secret or file body (test with planted values).
- [ ] Lint, typecheck, full suite pass.
