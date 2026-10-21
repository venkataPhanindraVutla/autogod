# `packages/tools/stub`

**Responsibility:** Phase-0 stub MCP tool servers used by the end-to-end demo.

**Owning tasks:** T-013 (tool half)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package imports only `@omnis/capability-spec`, `@omnis/shared`, and Node. It does not import `@omnis/harness`.

**Workspace name:** `@omnis/tools-stub`. Dependencies: `@omnis/shared` and `@omnis/capability-spec` (`workspace:*`). No other npm dependencies.

## Servers

Two stdio servers, both built with `attachToolServer` from the T-002 kit.

| Server | Tools | Tier | Notes |
|---|---|---|---|
| `attachEchoServer` | `stub.text.echo` | 0 | Read-only. Returns the string in `after.text`. |
| `attachFsServer` | `stub.fs.read` | 0 | Read-only. Returns UTF-8 text from an absolute path inside `roots`. |
| `attachFsServer` | `stub.fs.delete` | 3 | Preview only. A live call still returns `dry_run: true` and does not remove the file. |

Capability ids are `domain.verb`. The brief names `echo`, `fs-read`, and `fs-delete` are not legal ids (the contract rejects hyphens), so the ids are `stub.text.echo`, `stub.fs.read`, and `stub.fs.delete`.

`stub.fs.delete` declares `dry_run: true`, idempotency key `stub.fs.delete:declared`, and `undo_handle: null` with the reason that the stub never applies a delete, so there is nothing to undo. `before` is whether the path exists. `after` is the planned state (`exists: false`). Neither field carries file bytes. Rungs are `T0` only. No tier escalation: the base tier is already 3, and an escalation must raise the tier.

`stub.fs.read` and `stub.fs.delete` take `roots`, the granted directories. The path must be absolute. After `path.resolve` and `realpath`, it must sit inside one of those roots. Anything else is `E_DENIED` and is not statted, read, or previewed. A missing path inside a root is `E_UNSUPPORTED` for read. Permission denied is `E_DENIED`. A directory, a binary file, or a file that would not fit in one tool result is `E_UNSUPPORTED`. Explanations are fixed strings: they do not include the path or the file body. The logger records `ok` and, on failure, the error code. `stub.fs.delete` stays tier 3.

## Questions

None. Confirmation for tier 3 is the harness policy engine, not this process.
