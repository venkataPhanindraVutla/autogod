# T-212 Slack and Teams

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-210, T-018, T-016 |
| PRD use cases | COM-004, COM-005, COM-006 |
| Target path | `packages/tools/comms/chat`; one additive file in `packages/tools/comms/gateway` |
| Size | M |

## Goal
Slack (Web API, user token) and Microsoft Teams (Graph) as chat **connectors** behind `comms.message.send/search/react` and `comms.account.status`, plus `comms.presence.set` for the user's status.

## Read first
`tasks/B10-builder-rules.md`, `packages/tools/comms/gateway`, ADR-0005 amendment 1, `ARCHITECTURE.md` §7.4.

## Requirements
1. **Connectors.** `slack`: `chat.postMessage` (with `thread_ts` for replies), `conversations.history`/`replies`, `search.messages`, `reactions.add/remove`, `users.profile.set`. `teams`: Graph chats and channel messages, replies, `setReaction`/`unsetReaction`, `presence/setUserPreferredPresence` and status message. All `fetch` via the gateway token flow; loopback fakes in tests.
2. **Targets.** A recipient is a channel or user id resolved from a name through a read-only lookup; the preview shows the resolved display name and workspace. A Slack Connect channel, a guest, or a Teams external tenant counts as `external_recipient` (tier 3).
3. **Presence.** `comms.presence.set` (tier 1, rung T1) in a new gateway file `presence.ts` with an optional `setPresence` on `Connector`; reads the current status first and returns an undo handle that restores it, including expiry.
4. **Idempotency.** T-211 (in parallel) adds a gateway send journal that wraps every outbound mutation and passes a `client_id`. Your connectors implement `findByClientId(req: { account: Account; client_id: string }, ctx: ConnectorContext): Promise<{ id: string } | null>`: Slack posts carry the client id in message `metadata` and are found through `conversations.history`; Teams posts carry it in a hidden attribute or the message's `id` mapping. Test the method directly; the end-to-end crash/resume test runs after both merge (integrator).
5. **Untrusted.** History and search results are tagged `untrusted: { source: 'chat' }`; mrkdwn/HTML stripped; length-capped.
6. Rate limits: honour `Retry-After` (Slack 429, Graph 429/503) with a bounded wait; beyond the bound return E_TIMEOUT.
7. Do not edit gateway files other than the new `presence.ts` and one registration line; report anything else you need.

## Acceptance
- [ ] Send and reply are tier 2; external channel or tenant raises tier 3 (tests per connector).
- [ ] React and presence set return undo handles that restore the previous state (tests).
- [ ] `findByClientId` finds a posted message and returns null for an unknown id, per connector (tests).
- [ ] 429 with `Retry-After` is honoured; overlong wait gives E_TIMEOUT (test).
- [ ] Reads carry `untrusted.source = 'chat'` (test).
- [ ] Lint, typecheck, full suite pass.

## Out of scope
Discord, Telegram, WhatsApp (GUI only, later). Huddles and calls (T-213 covers meetings).
