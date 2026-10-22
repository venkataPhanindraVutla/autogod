# T-027 Responses request and response adapter (live-run fix)

| Field | Value |
|---|---|
| Phase | Live-run fix |
| Depends on | T-004, T-026 |
| Target path | `packages/harness/src/gateway/transport.ts` (and its tests), `packages/harness/src/runtime/runtime.ts` (`KNOWN_ERRORS` only), gateway README |
| Size | S |

## Problem
The first live task ("hi") failed with "the task failed unexpectedly". Every caller of `gateway.complete` passes a payload object, for example the router's `{input, schema}` or the planner's `{task, intent, capabilities, json_schema}`. The transport has two faults:
- **Request.** It posts that object unchanged as the Responses `input`. OpenAI returns 400, because `input` must be a string or a message list and the schema belongs in `text.format`.
- **Reply.** It returns the raw Responses `output` (an array of output items). Callers expect the parsed JSON object.

Two further faults hide the cause:
- `TransportError` is not in the runtime's `KNOWN_ERRORS`, so its fixed message is replaced by the generic one.
- OpenAI requires the schema root to be `type: "object"`. The router's schema is a union (`anyOf`/`oneOf` at the root), which gives a 400 `invalid_json_schema`.

## Requirements
The integrator verified this exact mapping live with the router (2026-10-22).

1. **Request mapping** in `createResponsesTransport().complete`:
   - **String input** is sent as `input` unchanged.
   - **Object input:** take `schema ?? json_schema` as the format, `instructions` (when it is a string) as a prefix, and the rest as the payload. Send:
     - `instructions`: the optional prefix, a blank line, then this fixed sentence: "You are a component of Omnis, a local laptop agent. The user message is a JSON payload; follow its \"task\" field." When a format is present, add "Reply with JSON only, matching the response schema."
     - `input`: `[{ role: 'user', content: JSON.stringify(rest) }]`.
     - With a format, `text: { format: { type: 'json_schema', name: 'omnis_output', schema, strict: false } }`. Remove a top-level `$schema` key. A root that is not `type: 'object'` is wrapped as `{type:'object', properties:{result: <schema>}, required:['result'], additionalProperties:false}`, and the reply is unwrapped from `.result`.
   - `model` and `store: false` as today.
2. **Reply mapping:**
   - Concatenate the `text` of every `output_text` content part, from every `output` item of `type: 'message'`.
   - With a format: `JSON.parse` the text (then unwrap if wrapped). An empty or unparseable text throws `GatewayError('E_UNSUPPORTED', 'model reply was not valid JSON')`, a fixed message with no body text.
   - Without a format: return the text string.
   - A `refusal` content part, with no output text, throws `GatewayError('E_DENIED', 'the model refused the request')`.
   - Usage comes from `usage.input_tokens` and `usage.output_tokens`, as today.
3. **Errors.**
   - Add `TransportError` to `KNOWN_ERRORS` in `runtime.ts`. Its messages are fixed text with the status code only.
   - Do not add response bodies to any error.
4. **Computer use.** The `computer` alias (`computer-use/loop.ts`) passes no schema. Leave its behaviour as it is (text reply). Do not build the computer-use tool call here; note it under README Questions.
5. **Tests** (fake fetch only, no network):
   - The request body for a string input.
   - The body for an object input with `schema`, with `json_schema`, and with `instructions`.
   - The root-union wrap and unwrap.
   - `$schema` stripped.
   - Reply parsing from a realistic Responses body. Include a `reasoning` item before the `message` item, and two `output_text` parts.
   - Invalid JSON gives `E_UNSUPPORTED`; a refusal gives `E_DENIED`.
   - The key never appears in a body, error or trace.
   - The runtime surfaces a `TransportError` message, not the generic one.
   - Existing gateway, router, planner and runtime tests stay green. Update any transport test that asserted the old pass-through body.

## Acceptance
- [ ] `pnpm lint`, `pnpm typecheck` and `pnpm test` are green on macOS.
- [ ] Live, the integrator checks with the owner's key: "hi" and a multi-step request get past routing and planning.
