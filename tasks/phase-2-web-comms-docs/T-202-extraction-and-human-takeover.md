# T-202 Extraction and human takeover

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-200, T-014, T-018, T-016 |
| PRD use cases | WEB-007, WEB-009; needed by UC-CMP-002 (receipt extraction) |
| Target path | `packages/tools/browser/extract`, `packages/tools/browser/agent-browser` (one new capability), `packages/harness/src/executor` (needs_human pause), `apps/shell/ui` (takeover panel on mocks) |
| Size | L |

## Goal
Turn a page (or a downloaded file) into schema-checked JSON/CSV, and let any node pause for a human (2FA, CAPTCHA, hardware key) and resume.

## Read first
`tasks/B10-builder-rules.md`, `packages/tools/browser/agent-browser`, `packages/harness/src/computer-use/loop.ts` (existing `needs_human` stop), `packages/harness/src/executor`, `apps/shell/ui` (takeover panel on mocks), `ARCHITECTURE.md` §4.2 and §7.3.

## Requirements
1. **Readable content.** `browser.page.extract` (tier 0, rung T3) in agent-browser returns main content as Markdown (Readability-style algorithm implemented locally; no new dependency) plus tables as arrays, tagged `untrusted: { source: 'web_page' }`, length-capped.
2. **Structured extraction lives in the harness, not the tool** (tools make no model calls). Add `packages/harness/src/extract`: given Markdown and a JSON Schema, call the `ModelGateway` alias `fast` with structured output, validate with Zod/JSON Schema, retry once on validation failure, then return E_PARTIAL with the invalid fields. Output is still untrusted (it came from page text). CSV writer with formula-injection guard (cells starting with `= + - @` are prefixed).
3. **needs_human.** You are authorised to add to `packages/capability-spec/src/contract.ts` one optional ToolResult field `needs_human?: { reason: 'otp' | 'captcha' | 'hardware_key' | 'login' | 'other', detail: string }`. Agent-browser returns it when the snapshot shows a login/OTP/CAPTCHA wall (heuristics on roles, names and autocomplete `one-time-code`). The executor checkpoints the node as `waiting_human`, emits an IPC event, and resumes the same node when the user signals done (or cancels). The kill switch still aborts.
4. **Takeover panel.** The shell's existing takeover panel (mocks) gets the event shape and "Resume" / "Cancel" actions wired to mock IPC; real IPC is T-305.
5. Credentials: if a login form is present and a matching `{{cred:...}}` exists, fill via the credential broker at the tool boundary; OTP and CAPTCHA are never automated.

## Acceptance
- [ ] Extract returns Markdown and tables from fixture pages, tagged untrusted (tests).
- [ ] Structured extraction validates, retries once, then E_PARTIAL (tests with a fake gateway).
- [ ] CSV formula injection guard (test).
- [ ] OTP/CAPTCHA fixture pages yield `needs_human`; executor pauses, survives restart, resumes on signal, aborts on kill (tests).
- [ ] Takeover panel renders the event and sends resume/cancel (UI test on mocks).
- [ ] Lint, typecheck, full suite pass.

## Out of scope
CAPTCHA solving (never). Extraction from the user's own browser (T-201 later).
