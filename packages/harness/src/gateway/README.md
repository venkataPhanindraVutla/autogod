# `packages/harness/src/gateway`

**Responsibility:** ModelGateway: aliases, retry, budgets, redaction, tracing. The only place model SDKs are imported.

**Owning tasks:** T-004

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`loadGatewayConfig` reads six aliases (`fast`, `reason`, `computer`, `voice`, `embed`, `transcribe`) and a `budget.maxTotalTokens` cap. `createModelGateway` resolves an alias to the configured model string. Any other name throws `GatewayError` with `E_UNSUPPORTED`. The gateway does not substitute a model.

Every transport request sets `store: false`. `createResponsesTransport` posts that flag and keeps the provider key in the request header only. Failures from that transport do not include the key or the response body.

Request and reply mapping (T-027). A string `input` is sent as is. An object `input` is split: `schema ?? json_schema` becomes `text.format` (`json_schema`, name `omnis_output`, `strict: false`), `instructions` (a string) prefixes a fixed system sentence, and the remaining keys go as one user message of JSON. `$schema` is removed. OpenAI needs an object root, so any other root (`anyOf`/`oneOf`) is wrapped as `{result: <schema>}` and the reply is unwrapped. The reply is the joined `output_text` of every `message` item. With a schema it is `JSON.parse`d (bad or empty text gives `E_UNSUPPORTED`, "model reply was not valid JSON"); without one the text string is returned. A refusal with no text gives `E_DENIED`. No error carries a response body, and `TransportError` messages are the fixed text with the status code, so the runtime shows them.

Retry runs only when the transport throws `TransportError` with `retriable: true`, up to `retry.maxAttempts`. Budget overruns throw `BudgetExceededError` and are not retried. Usage is added before the error is thrown, so a later call also fails once the cap is passed.

Traces and the log sink are passed through `redact`. The object returned from `complete` is not redacted: the caller needs the model output. `{{cred:name}}` is preserved in traces.

`complete` takes `record_content?: boolean` (default `true`). With `false`, the log line and trace span keep only metadata: alias, resolved model, token counts, latency, status (and `error_code` on failure) and the input and output lengths. Input, output and tool arguments are dropped, and a failed call logs no error message. `voice.turn` passes `false` on every step so transcripts and spoken replies never reach local logs or traces. The gateway has no on-disk prompt or response cache; if one is added, `record_content: false` calls must bypass it.

`embed(text)` and `embedMany(texts)` (T-026) resolve the `embed` alias and post `{model, input}` to `embeddings.url` (config, default `https://api.openai.com/v1/embeddings`), not to the Responses endpoint. Retry, budget (usage `prompt_tokens`), redaction and tracing match `complete`; vectors are never traced, and `record_content: false` keeps only the input length. The retriever embeds descriptions in batches of 100.

The lint rule `omnis/no-openai-sdk` rejects `openai` and `@openai/*` imports outside this folder.

## Questions

The `computer` alias (`computer-use/loop.ts`) passes no schema, so it gets a text reply. Building the computer-use tool call on the Responses API is not done here and is still open.

The budget unit is total tokens (input + output) from the transport's usage object. Wall-clock and request-count caps are not implemented here; ARCHITECTURE §4 names model tokens as the model budget, and the typed error is `BudgetExceededError`. No OpenAI SDK package is installed. The Responses transport is the provider boundary, and tests pass a fake `fetch`.
