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

## Task API (T-020)

Schemas: `methods.ts` (`IPC_METHODS`, params and results, `IpcHandlers`) and `events.ts` (`TaskEventSchema`). Both are exported from this entry; apps use `callMethod` and `subscribeTasks` for typed calls and events. Every object is strict: a `persona` field is `-32602`.

| Method | Notes |
|---|---|
| `task.submit {text, source, context?, untrusted?}` | `source`: text, voice, schedule, event. Schedule and event tasks always ask before tier 2. `untrusted: [{source, label, text}]` carries event payloads as tainted context (T-304); never put them in `text`. |
| `task.answer`, `task.reject`, `task.cancel`, `task.status`, `task.list {limit}` | |
| `task.confirm {task_id, node_ids, method, taint_ids?, readback?}` | Voice never approves tier 3 (`E_DENIED`). Voice tier 2 needs `readback` equal to the event's `readback` (several nodes: ascending node id, joined by `\n`). Taint ids from the event must be echoed. |
| `task.resume_human {task_id, node_id}` | |
| `task.save_recipe {task_id, name, method}` | `voice` is `E_DENIED`. |

Errors: JSON-RPC `-32000` with `data.code` (`E_DENIED`, `E_UNSUPPORTED`); `-32602` invalid params (paths only, no values). Events: `task.created|needs_input|plan|needs_confirmation|node_started|node_finished|needs_human|finished|failed|aborted|refused`.

## Trigger API (T-304)

Schemas: `triggers.ts`. `trigger.create|enable|disable|delete` take `method: click|key` (a voice method is `-32602`); `trigger.list`; `trigger.cancel_fire {fire_id, method}` cancels a fire inside its window. The `trigger.fired` event (`parseTriggerEvent`) has phases `announced`, `cancelled`, `started`, `skipped` and carries ids and counts only, never payload text.

## Local voice API (T-308, ADR-0009)

Schemas: `voice.ts`. The helper listens and speaks; the daemon decides what to say.

| Method | Notes |
|---|---|
| `voice.local_config {persona_context, settings?}` | `{mode, glossary, stt_engine, native_voice, persona:{id, strategy, ref_voice?, instruct?, kokoro_voice?, speed}, design_prompt, design_prompt_hash}`. `settings` (`stt_engine`, `native_voice`, `strategy`) are the user's Settings, owned by the UI. `E_UNSUPPORTED` when a call or screen share silences voice. |
| `voice.turn {conversation_id, transcript, persona_context}` | A short tool-calling conversation on the `fast` alias with exactly `delegate`, `status`, `cancel`. Returns `{segments}` (plain reply sentences, persona register). History: 12 turns per conversation, in memory. |
| `voice.close {conversation_id}` | Drops that conversation's history. |
