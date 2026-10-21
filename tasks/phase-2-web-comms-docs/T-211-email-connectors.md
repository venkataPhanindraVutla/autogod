# T-211 Email connectors

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-210, T-018, T-016 (contract `untrusted` fields) |
| PRD use cases | COM-001, COM-002, COM-003; needed by UC-CMP-002 |
| Target path | `packages/tools/comms/email`; additive files in `packages/tools/comms/gateway` |
| Size | L |

## Goal
Gmail API, Microsoft Graph mail and generic IMAP/SMTP as **connectors** behind the existing gateway capabilities (`comms.message.send/search/label/react`, `comms.account.status`), plus the new `comms.message.draft`. Sends are durably idempotent.

## Read first
`tasks/B10-builder-rules.md`, `packages/tools/comms/gateway` (README, `connector.ts`, `capabilities.ts`, `tokens.ts`), ADR-0005 amendment 1, `ARCHITECTURE.md` §6 and §7.4.

## Requirements
1. **Connectors.** `gmail` (REST via `fetch`, scopes `gmail.modify`, `gmail.compose`), `graph-mail` (Graph `/me/messages`, `/me/sendMail`, `Mail.ReadWrite`, `Mail.Send`), `imap-smtp` (`imapflow` + `nodemailer`; password via `{{cred:...}}` resolved at the last moment). Each implements the gateway `Connector`. Providers are data in `providers.ts` style; no real endpoint is contacted in tests (loopback fakes).
2. **Draft.** Add `comms.message.draft` (tier 1, rung T1, undo = delete the draft) in a new gateway file `draft.ts` and an optional `draft` method on `Connector`. Draft is what the CMP-002 golden task needs before `comms.message.send`; move `comms.message.draft` out of `pending_capabilities` and make phase-2 alignment pass.
3. **Send.** Tier 2; recipient outside the account's own domain (or not seen in the user's sent mail, via an injected address book) raises tier 3 through the existing `external_recipient` trigger. Recipients are read back before sending (the preview lists To/Cc/Bcc, subject, attachment names and sizes). Attachments: optional paths under granted roots, 25 MB total limit.
4. **Durable idempotency** (B10 rules): add `gateway/src/send-journal.ts` (node:sqlite, per-user runtime dir passed in, 0600) and wrap every outbound gateway mutation (send, react, draft, presence) with it: generate a `client_id`, write `pending` before the connector call, `sent` with the provider message id after. Add an optional `Connector.findByClientId(account, client_id)` that the journal calls on resume to reconcile a `pending` entry before any retry (email: client-generated `Message-ID` header searched in Sent). T-212 implements the same method for chat in parallel, so keep its signature exactly: `findByClientId(req: { account: Account; client_id: string }, ctx: ConnectorContext): Promise<{ id: string } | null>`. Test: crash after provider accepted, before checkpoint → resume → exactly one send.
5. **Search and read.** Results are tagged `untrusted: { source: 'email' }` (contract field from T-016) and include from, subject, date, snippet, thread id. Bodies are converted to plain text and length-capped; no HTML reaches the model.
6. **Label/triage.** Gmail labels, Graph categories/folders, IMAP flags/folders; undo restores the previous set.
7. Never log message bodies, addresses beyond the domain, or tokens.

## Acceptance
- [ ] Each connector passes the gateway connector contract suite (send, search, label, draft, status) against a loopback fake.
- [ ] Send is tier 2; a new external recipient raises tier 3 (test).
- [ ] Draft works and CMP-002 alignment passes with no pending ids (test).
- [ ] Crash-after-send then resume yields exactly one send, for each connector (test).
- [ ] Search results carry `untrusted.source = 'email'`; HTML is stripped (test).
- [ ] An expired token refreshes once; `invalid_grant` returns E_DENIED with a reconnect explanation (test).
- [ ] Lint, typecheck, full suite pass.

## Out of scope
Push notifications and watch (T-304). Calendar. Rich HTML composition.
