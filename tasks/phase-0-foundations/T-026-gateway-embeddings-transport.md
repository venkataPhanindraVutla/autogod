# T-026 Gateway embeddings transport (live-run fix)

| Field | Value |
|---|---|
| Phase | Live-run fix |
| Depends on | T-004, T-009 |
| Target path | `packages/harness/src/gateway`, `packages/harness/src/retriever`, `packages/harness/src/launcher` (error message), `packages/harness/src/daemon/main.ts` |
| Size | S |

## Problem
The first live start fails with `omnisd failed to start: indexing capabilities failed`, for two reasons:
- The retriever embeds capability descriptions with `gateway.complete('embed', {input})`. The gateway's only transport posts to the Responses endpoint (`OMNIS_MODEL_ENDPOINT`, `/v1/responses`), and OpenAI does not serve embedding models there.
- The launcher's `E_INDEX` message drops the underlying error code and message, so the cause is invisible.

## Requirements
1. **Embeddings call.** Add `embed(text, {signal})` to `ModelGateway`. It resolves the `embed` alias and posts `{model, input}` to the embeddings endpoint.
   - **Config:** gateway config `embeddings.url`, default `https://api.openai.com/v1/embeddings`.
   - **Return value:** `data[0].embedding` as `number[]`.
   - **Shared behaviour:** retry, budget (usage `prompt_tokens`), redaction and tracing work as in `complete`. With `record_content: false`, traces carry the input length only.
   - **Key handling:** the key stays in the header only, and errors never include the key or the response body.
2. **Retriever.** The retriever uses `gateway.embed`. Keep the `RetrieverError` codes.
3. **Batching.** Embed capability descriptions in batches (the embeddings API accepts an array `input`) to keep startup fast: one call per up to 100 descriptions.
4. **Error message.** The launcher's `E_INDEX` message includes the underlying error code and its short message. That message must already be free of secrets and response bodies.
5. **Tests:**
   - A fake fetch checks the URL, body shape, batching, parsing, the retry on 429/5xx, a budget overrun, and that the key never appears in errors or traces.
   - The retriever indexes through `gateway.embed`.
   - The launcher error carries the cause.

## Acceptance
- [ ] The daemon starts against the real OpenAI API. The integrator checks this live with the owner's key, which is never put in tests.
- [ ] Lint, typecheck and the full suite are green on macOS.
