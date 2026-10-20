# `packages/harness/src/ipc`

**Responsibility:** JSON-RPC over a unix socket and the event stream to the UI.

**Owning tasks:** T-003

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace path:** `@omnis/harness/ipc`. Apps may import this entry and no other harness module.

## Protocol

`startOmnisd({ socketPath })` listens on a unix socket created with mode `0600`. Frames are one JSON value per line.

| Request method | Result |
|---|---|
| `ping` | `{ pong: true }` |
| `subscribe` | `{ subscribed: true }`, then notification frames `{ "method": "event", "params": { "type", "payload" } }` |

Unknown methods return JSON-RPC `-32601`. A line that is not JSON returns `-32700`. A second `startOmnisd` on a live socket throws instead of unlinking it. `stop` closes the listener and removes the socket file. Calling `stop` again is a no-op.

The socket path is an argument. Tests use `os.tmpdir()`, not the home directory.
