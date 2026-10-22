# T-503 Diagnostics and ledger viewer

| Field | Value |
|---|---|
| Phase | Phase 5 — Product (B14 wave A) |
| Depends on | T-006 (ledger), T-020 (IPC) |
| PRD use cases | SAF-002 |
| Target path | `packages/harness/src/ipc` (new methods), `packages/harness/src/ledger` (read API only), `packages/harness/src/diagnostics` (new), `apps/shell/ui/src/panels` |
| Size | M |

## Goal
The user can see what Omnis did, and check that the record has not been altered. They can also opt in to local diagnostics that hold no personal content.

## Requirements
1. **IPC.** Add the method names to the Rust allowlist and regenerate it.
   - `ledger.page {before_seq?, limit ≤ 100, task_id?}` returns records exactly as stored. They are already redacted; never un-redact.
   - `ledger.verify` returns `VerifyResult`.
   - `ledger.export` writes a JSONL copy to `~/.omnis/exports/ledger-<timestamp>.jsonl` (data dir from settings) and returns the path. The path is not caller-chosen.
2. **Ledger panel.**
   - Paged list, newest first. Columns: time, task, capability, tier, rung, approver (user / auto / voice) and outcome.
   - Filter by task.
   - Verification runs on open and shows "Verified" or "Chain broken at #N" (role `status`, announced politely).
   - "Export" reveals the file in Finder through a fixed Rust command.
   - Read-only: no delete or edit.
3. **Diagnostics.**
   - Off by default. Toggle: `settings.diagnostics {enabled, method:'click'|'key'}`; voice cannot change it.
   - When on, the daemon appends events to `~/.omnis/diagnostics.jsonl`. Allowed fields are an allowlist schema: event kind, capability id, tier, rung, error code, durations, counts, app version.
   - Never stored: arguments, paths, text, transcripts, recipients or URLs.
   - Retention is 30 days or 10 MB, oldest dropped first.
   - "Export diagnostics" writes a bundle beside the ledger export.
   - There is no network upload; it needs the T-500 backend and is out of scope.
4. **Tests.**
   - Diagnostics are off by default and write nothing while off.
   - The schema rejects any field outside the allowlist; a test feeds an event carrying a path and a text field, and neither appears in the file.
   - Retention.
   - Ledger paging.
   - A broken chain fixture shows "Chain broken at #N".
   - Export paths stay under the data dir.

## Acceptance
- [ ] Diagnostics off by default; no personal content can be recorded (tests).
- [ ] The ledger viewer shows verified chain status, including a broken-chain fixture (test).
- [ ] Lint, typecheck, full suite green; README and `docs/traceability.md` (SAF-002) updated.
