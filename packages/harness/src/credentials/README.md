# `packages/harness/src/credentials`

**Responsibility:** Credential references and injection at the tool boundary.

**Owning tasks:** T-011

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

The model is given `{{cred:name}}` only. `reference` and `forModel` do not read the store. `forLedger` is the same projection: the caller appends that value, not the result of `inject`. `inject` is the tool boundary. It deep-copies the template and replaces each reference with the store value. The input template is left unchanged.

`createKeychainAdapter` is the keychain port. A `KeychainBackend` is injected. This phase does not call the macOS `security` CLI and does not read the home directory. `null` from the backend means the name is absent. An empty string is a stored value.

Name grammar is `[A-Za-z][A-Za-z0-9_-]{0,127}`. A `{{cred:...}}` token that does not match is `E_DENIED` with the message `malformed credential reference`. The rejected text is not copied into the error or the log.

| Situation | Code | Explanation |
|---|---|---|
| Name absent | `E_DENIED` | `missing credential {{cred:name}}` (names sorted, comma-separated) |
| Name or token is not the grammar | `E_DENIED` | fixed text, token not echoed |
| Backend throws, or returns a non-string | `E_UNSUPPORTED` | `credential store failed for {{cred:name}}` |
| `AbortSignal` already aborted, or the backend throws `AbortError` | `E_TIMEOUT` | `aborted before credential injection` |

Store and backend messages are not copied and are not set as `cause`. A secret in a thrown `Error` must not leave the broker. Logs go through `createLogger` with the reference and the error code only. `inject`'s return value is not logged.

There is no capability in this folder. The brief names none, and injection is a read performed by the harness before the MCP call. No tier, `dry_run`, idempotency key, or undo handle applies. Nothing here calls a model, and nothing writes the ledger. Taint gating is T-010; this broker does not inspect taint and does not choose a tier.

## Safety checklist

- No mutating capability, so no tier, `dry_run`, idempotency key, or undo handle.
- Logs and errors carry references and error codes. The secret-absence test covers the log sink, the thrown error, the model projection, and the ledger file.
- This module does not pass arguments to a tool and does not read a taint flag.
- No model call.
- Imports `@omnis/capability-spec`, `@omnis/shared`, and `zod`. It does not import `packages/tools`.

## Questions

Missing and malformed names use `E_DENIED` because the contract has no separate missing-credential code and the broker refuses to invent a value. A failed read uses `E_UNSUPPORTED`. Those are the existing codes, not new ones.

`forModel` does not try to find raw secret strings that lack a `{{cred:name}}` token. Doing that needs every stored value and would rewrite prompt text when a secret is a common word. Callers put references in the prompt; `inject` is the only substitution.

1Password CLI is named in ARCHITECTURE §6 and is not in this brief. The ledger was not changed. `@omnis/harness` has no `./credentials` export because `packages/harness/package.json` is outside this task's path.

## Helper-backed keychain (T-108)

`createHelperKeychainBackend({ binary })` is a `KeychainBackend` that spawns the macOS helper (path from `OMNIS_MACOS_HELPER`, never imported) once per call and speaks the helper's stdin/stdout JSON. Names map to service `omnis.cred.<name>`, account `omnis`. The secret is never in argv or env, and the child's stderr is discarded. Wrap it with `createKeychainAdapter`. Tests run it against the helper in fixture mode (`OMNIS_KEYCHAIN_FIXTURE`).

Manual live check (not run by tests): with the helper built, `set` one `omnis.test` item, `get` it back, `delete` it, and look at it in Keychain Access in between (generic password, "This device only", not synced).

## OpenAI key (T-023a)

`omnisd` resolves the model key through the broker (`{{cred:openai}}`, Keychain service `omnis.cred.openai`, helper backend at `OMNIS_MACOS_HELPER`) on every model call. `OMNIS_MODEL_API_KEY` is a dev override that wins and is never stored. `settings.set_api_key {key, method: click|key}` writes the key once; the result is `{stored: true}` and the key is never returned or logged. Tests: `daemon/api-key.test.ts` (fixture helper, never the real Keychain).
