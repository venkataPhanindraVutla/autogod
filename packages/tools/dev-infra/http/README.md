# `packages/tools/dev-infra/http`

Typed HTTP client for `dev.http.request`. It does not shell out to curl and it does not import the test package.

Tests pass a fake transport. The default transport is `fetch` with `redirect: 'manual'` so an `Authorization` header is not replayed onto another host. No test calls it.

## Capability

| Field | Value |
|---|---|
| id | `dev.http.request` |
| tier | 2 |
| rungs | T1 |
| dry_run | yes |
| idempotency | `dev.http.request` |
| undo | none: an HTTP request has no general undo |
| tier_escalation | none |

Tier 2 is the external-send tier. `GET` does not lower it: a live call still requires an idempotency key. `DELETE` does not raise it. The contract's trigger list has no HTTP method, host, or prod-profile trigger, so none is declared.

`http` and `https` only. Userinfo in the URL is `E_DENIED`. Any other scheme is `E_UNSUPPORTED`. The result carries the status, auth and cookie headers replaced with `[redacted]`, and a JSON key/type summary. Response values are not returned. Query parameters named like secrets are redacted in the URL that is returned.

## Safety checklist

- [x] The mutation declares tier, dry_run, an idempotency key, and a written reason for a null undo handle.
- [x] Logs, errors, and results do not include authorization, cookies, or response values.
- [x] The tool does not take targets from another tool's output. The URL is an argument on this call.
- [x] No model call.
- [x] Imports are the capability contract and shared.

## Questions

- A prod host or `DELETE` stays at tier 2 until the contract grows a trigger for it. Adding one locally is not allowed.
- Integrator: register `httpRequest` from `@omnis/dev-http`. Lockfile importer:

```yaml
packages/tools/dev-infra/http:
  dependencies:
    '@omnis/capability-spec':
      specifier: workspace:*
      version: link:../../../capability-spec
    '@omnis/shared':
      specifier: workspace:*
      version: link:../../../shared
```

No `package.json` here, for the same frozen-lockfile reason. Zod is capability-spec's existing install, reached by a relative path, so this package does not add an npm dependency. `tsc -p packages/tools/dev-infra/http/tsconfig.json` covers this folder; root `pnpm typecheck` does not until the importer exists.
