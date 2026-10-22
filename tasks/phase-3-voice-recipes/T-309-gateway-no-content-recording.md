# T-309 No content in gateway logs for voice

| Field | Value |
|---|---|
| Phase | Phase 3 follow-up (ADR-0009, B13 safety rule) |
| Depends on | T-004 (ModelGateway), T-308 |
| Target path | `packages/harness/src/gateway`, `packages/harness/src/voice/local.ts` |
| Size | S |

## Goal
Voice transcripts and spoken replies never reach local logs or traces. Today the gateway's log and tracer record the redacted model input and output of every call, so `voice.turn` content is recorded.

## Requirements
1. **Per-call option.** Add `record_content?: boolean` to gateway calls (default `true`, so other callers are unchanged). When `false`, the log line and trace span keep only metadata: alias, resolved model, token counts, latency, status, error code and the input/output lengths. The input text, output text and tool arguments are dropped.
2. **Voice uses it.** `voice.turn` passes `record_content: false` on every step.
3. **Caches.** If the gateway caches prompts or responses on disk, calls with `record_content: false` bypass that cache.
4. **Tests.** Use a capturing logger and tracer. Run a `voice.turn` with a recognisable transcript and reply, and assert neither string appears anywhere in captured logs, spans or cache files, while the metadata is present. A default call still records content as before.

## Acceptance
- [ ] No transcript or reply text in logs, traces or caches for `voice.turn` (test).
- [ ] Other callers unchanged (existing gateway tests green).
- [ ] Lint, typecheck, full suite green; gateway README documents the option.
