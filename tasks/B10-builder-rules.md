# B10 builder rules

Every B10 subagent follows `tasks/B9-builder-rules.md` **plus** the changes below. Where they differ, this file wins.

## Allowed new dependencies (nothing else)
| Task | Package(s) | Notes |
|---|---|---|
| T-211 email | `imapflow`, `nodemailer` | IMAP and SMTP only. Gmail API and Microsoft Graph use `fetch` through the T-210 gateway. |
| all others | none | T-201 builds the MV3 extension with `tsc` only — no bundler. |

## Outbound sends are durably idempotent (T-211, T-212, T-213)
Any capability that sends something to another person (email, chat message, reaction, meeting invite) must store its idempotency key and outcome in a durable store (SQLite via `node:sqlite`, under the per-user runtime directory) **before returning**, and must check it before sending. A daemon crash between "sent" and "checkpointed" must not cause a second send on resume. Test it: simulate a crash after the provider accepts the message and before the executor checkpoints, then resume and assert exactly one send.

## Untrusted content
Every read from a mailbox, chat, meeting chat, web page or document returns content tagged untrusted with its source (`email`, `chat`, `web_page`, `document`, `tool_output`). Recipients, channels, URLs, paths and amounts taken from that content must not reach a tier ≥2 argument without confirmation (T-016 enforces it in the executor; your capability must still declare the escalation triggers correctly).

## Connector rungs
Official provider APIs (Gmail, Graph, Slack Web API, Teams via Graph) are rung **T1**, not T0. Local CLIs and OS APIs stay T0.

## Capability ids
`domain.area.verb` (ADR-0005 and amendment 1), enforced by `capability-spec` once T-018 merges. Comms is channel-agnostic: email and chat are **connectors** behind `comms.message.send/search/label/react/draft` and `comms.account.status` (the connector is an argument), not new capabilities per channel. T-212 adds `comms.presence.set`. Meetings add `comms.meeting.*`. Browser ids are `browser.page.*`; T-201 adds `browser.tab.*` and `browser.session.*`. Take existing ids from code; never invent a family id.

## Launch order
Wave 1: T-016, T-017, T-018, T-107, T-126. Wave 2 (branched from `main` after T-018 and T-016 merge; both change the contract): T-108, T-201, T-202, T-211, T-212, T-213, T-231.

## Shared files you may NOT edit
Same integrator-owned list as B9, plus `Bridge.swift`, `helper-collision.test.ts` and `packages/harness/package.json`. Report the change you need.

## Done
As in B9: every acceptance box mapped to a named test or documented manual check, lint/typecheck/full test suite pass, commit with the Co-Authored-By trailer, lockfile not committed, report under 20 lines.
