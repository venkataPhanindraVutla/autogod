# `packages/harness/src/ledger`

**Responsibility:** Hash-chained audit ledger.

**Owning tasks:** T-006, T-503

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`openLedger(path)` creates an SQLite file (`node:sqlite`). `append` writes one row: timestamp, node, tool, redacted args, result digest, rung, tier, approver (`user`, `auto`, or `voice`), and the SHA-256 of the previous row. The first row chains from 64 zero hex digits. Triggers reject `UPDATE` and `DELETE`. There is no update method. Undo is not available: removing a row would change every later hash.

`verify` and `verifyLedger` recompute the chain. A changed cell returns `{ ok: false, seq, reason }`. `exportTo` writes `{ entries }` as JSON. The export contains the redacted arguments, not the original ones. The result body is not stored, only its digest, so a secret in the result does not land in the file.

Tests use a directory from `os.tmpdir()`.

## Questions

The driver is the Node 22 builtin. Approver `voice` is recorded and not rejected; whether voice may approve is the policy engine's decision. Screenshots are redacted out of args rather than stored beside the ledger.
