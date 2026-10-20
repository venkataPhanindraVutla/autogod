# `packages/shared`

**Responsibility:** Logger, ids, errors, and the MCP tool-server kit (define once, serve over MCP stdio, contract tests).

**Owning tasks:** T-002

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/shared`. Imports nothing inside this repo (ADR-0002). Capability metadata is passed in; this package does not import `@omnis/capability-spec`.

## Kit

`defineTool` is the one definition. `assertCapabilityContract` rejects a definition that omits `tier`, `dry_run`, or `idempotency_key`, and rejects a mutation whose `dry_run` is not `true`. `attachToolServer` speaks newline-delimited JSON-RPC (`initialize`, `tools/list`, `tools/call`) on a pair of streams. `exampleEcho` is the read-only stub (`example.echo`).

A mutation call must send `idempotency_key`. The same key and the same arguments return the cached result and do not run the handler again. The same key with different arguments returns `E_DENIED` and does not run. A dry run does not consume the live key. Handler exceptions are replaced with `tool handler failed` so the message cannot carry a secret out on stdout.

`createLogger` redacts before write. The default sink is a no-op. `{{cred:name}}` references are kept.

## Questions

Shared cannot import the contract package, so the kit checks the contract fields itself instead of calling `defineCapability`. Callers that already used `defineCapability` pass those fields through. No extra tier, rung, or error code was added. The four tool error codes match the contract.
