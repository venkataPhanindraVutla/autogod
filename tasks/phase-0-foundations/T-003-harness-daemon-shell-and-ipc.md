# T-003 Harness daemon shell and IPC

| Field | Value |
|---|---|
| Phase | Phase 0 — Foundations |
| Depends on | T-000 |
| PRD use cases | — |
| Target path | `packages/harness/src/ipc` |
| Size | M |
| Owner | Cursor (builder) |
| Reviewer | Claude (architect) |

## Goal

Start omnisd with local JSON-RPC over a unix socket and a streamed event channel.

## Context to read first

1. `AGENTS.md` (rules that always apply)
2. `ARCHITECTURE.md`: §2 (layers), §3 (action ladder), §4 (orchestration), §6 (safety)
3. `.cursor/rules/*.mdc`
4. `packages/harness/src/ipc/README.md`
5. `packages/capability-spec` (once T-001 is merged, it is the only contract you may use)

## Deliverables

- Code, tests and an updated `README.md` under `packages/harness/src/ipc`
- Row for `T-003` moved to Done in `tasks/STATUS.md`
- Matching rows in `docs/traceability.md` for the listed use cases (if any)

## Interface

Capabilities, tiers and rungs come from `packages/capability-spec`. Do not add fields, tiers or rungs locally. If the brief seems to need one, stop and write it in **Questions** below.

## Acceptance criteria

- [x] Daemon starts and stops cleanly
- [x] ping RPC works
- [x] event stream test passes
- [x] socket file mode is 0600

## Out of scope

- Anything listed in a later task in `tasks/STATUS.md`
- New capabilities not named in this brief
- UI beyond what this brief names

## Safety checklist (answer in the PR)

- [ ] Every mutating capability declares tier, dry_run, an idempotency key, and an undo handle (or the reason it has none)
- [ ] No secret, file body or screenshot is written to logs
- [ ] Tainted (untrusted) input never reaches a tier ≥2 argument
- [ ] Model calls go through `ModelGateway` only
- [ ] Layer boundaries respected (`tools/*` imports only `capability-spec` and `shared`; `harness` never imports `tools/*`)

## Done when

PR merged with passing tests, README updated, STATUS row moved to Done, zero boundary-lint violations, and the reviewer's five gates passed (see `tasks/README.md`).

## Questions

One socket carries both JSON-RPC and the event stream. Events are notifications `{ "method": "event", "params": { "type", "payload" } }`. The brief says "a unix socket" and "a streamed event channel", so they share the connection. The socket path is an argument; tests use `os.tmpdir()`.
