# `packages/tools/comms/chat`

**Responsibility:** Slack and Teams.

**Owning tasks:** T-212

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## What is here

- `slack.ts`: `createSlackConnector` (Web API, user token) and `slackProvider()`. Recipients are `#name`, `@name`, or ids (`C…`, `G…`, `D…`, `U…`); names resolve through read-only `conversations.list`/`users.list`. Message ids are `<channel>:<ts>`; replies pass `thread_id` (`<channel>:<thread_ts>`). Slack Connect channels, guests and users of another workspace are `external`.
- `teams.ts`: `createTeamsConnector` (Microsoft Graph) and `teamsProvider()`. Recipients are `chat:<id>`, `channel:<teamId>/<channelId>`, `Team name/Channel name`, or a user address. Message ids are `chat|<chat>|<msg>` and `channel|<team>|<channel>|<msg>[|<reply>]`. Another tenant, guests and shared channels are `external`. The client id is carried in a hidden `data-omnis-cid` span in the message HTML.
- `http.ts`: one fetch path through the gateway token flow. `Retry-After` on 429/503 is honoured with an injected sleep, a per-wait and total bound (default 30 s) and at most 3 retries; beyond that the call fails with `E_TIMEOUT`. Also the chat text cleaner (markup stripped, 2000 characters).
- `testing/`: loopback fakes for Slack and Graph. Tests never reach the real services.

## Registration

```ts
connectors.register(createSlackConnector())
connectors.register(createTeamsConnector())
providers.register(slackProvider({ client_id }))
providers.register(teamsProvider({ client_id }))
```

Search results are tagged `untrusted: { source: 'chat' }` through `Connector.untrustedSource`.
Presence: Slack sets status text, emoji and expiry only; Teams also sets availability, and its undo drops the preferred-presence override (Graph does not expose the previous override).
