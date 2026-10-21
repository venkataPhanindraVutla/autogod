# `packages/tools/comms/gateway`

**Responsibility:** Connector interface, local OAuth, token storage.

**Owning tasks:** T-210

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## What is here

- `connector.ts`: the `Connector` interface (`send`, `search`, `label`, `react`, `status`) that T-211 (email), T-212 (chat) and T-213 (meetings) implement, plus a connector registry.
- `capabilities.ts`: `createGateway()` builds `comms.message.send` (tier 2, escalates to 3 on `external_recipient`), `comms.message.search` (0), `comms.message.label` (1), `comms.message.react` (1), `comms.account.status` (0). Mutations support `dry_run`, require an idempotency key (a retry replays the first result) and return before/after read-back. Label and react return an undo handle (`comms.message.undo`); send has none because a sent message cannot be recalled. Search results are marked `untrusted`.
- `providers.ts`: providers are data (endpoints, scopes, client id). Endpoints must be https, or loopback http for the fake.
- `oauth.ts`: authorization-code flow with PKCE (S256). A one-shot listener on `127.0.0.1` with an OS-assigned port receives the redirect; the state is compared in constant time and the Host header must be the loopback address.
- `tokens.ts`: `TokenManager` stores bundles in an injected `SecureStore`, refreshes near expiry (single flight per account, rotated refresh tokens adopted, `invalid_grant` drops the stored tokens), and resolves `{{cred:<provider>-<account>}}` to a fresh access token only inside connector calls via `ctx.resolve`.
- `secure-store.ts`: the port. The app layer supplies the Keychain-backed adapter; `testing/memory-secure-store.ts` is the fake.
- `mock-provider.ts`, `testing/fake-oauth-server.ts`: mock provider and connector, and a local fake OAuth server for tests.

## Secrets

Bundles are stored under `omnis.oauth.<provider>-<account>`, a namespace the harness credential broker does not read. Log lines, errors and results carry the `{{cred:...}}` name and fixed text only; provider response bodies are never copied.

## Adding a provider or connector

Register a `ProviderSchema` value and a `Connector`. Connectors build headers with `await ctx.resolve('Bearer ' + ctx.credentialRef)` and must not keep the result.

## Keychain store (T-108)

`keychain-store.ts`: `createHelperSecureStore({ binary })` implements `SecureStore` over the macOS helper's `keychain.*` methods (service = the `omnis.oauth.` key, account `omnis`; one helper process per call; no secret in argv or env). `createSecureStoreFromEnv(process.env)` uses it when `OMNIS_MACOS_HELPER` is set, otherwise every call fails `E_UNSUPPORTED` naming the variable. `server.ts` uses it.

Manual live check: with the helper built, `set` one `omnis.test` item, `get` it back, `delete` it, and view it in Keychain Access in between.
