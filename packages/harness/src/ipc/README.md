# `packages/harness/src/ipc`

**Responsibility:** JSON-RPC over unix socket and the event stream to the UI.

**Owning tasks:** T-003

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace path:** `@omnis/harness/ipc`. Apps may import this entry and no other harness module. T-000 leaves a placeholder module; T-003 replaces it with JSON-RPC.
