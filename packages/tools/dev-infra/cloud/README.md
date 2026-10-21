# `packages/tools/dev-infra/cloud`

**Responsibility:** `aws`, `gcloud`, and `az` wrappers. The profile defaults to `readonly`.

**Owning tasks:** T-124

**Import rules:** `@omnis/capability-spec`, `@omnis/shared`, and `zod`. This folder does not import `@omnis/harness` or `packages/tools/dev-infra/docker`. The default runner calls `executeShell` from `packages/tools/dev-infra/shell/src/index.ts`. Tests inject a runner, or point `bin` at a temp stub, so the suite never calls a cloud API. The runner env is built from `config_dir` and applied with `env -i` so `process.env` is not copied onto the CLI. `config_dir` must be an absolute directory that is not the real home.

## Capabilities

| id | tier | rungs | dry_run | undo |
|---|---|---|---|---|
| `dev.cloud.read` | 0 | T0 | yes | none: a read has nothing to undo. `prod_cloud_profile` raises to 3 |
| `dev.cloud.mutate` | 3 | T0 | yes | none: a cloud mutation has no general undo |

Read-only operations are aws `describe-*`, `get-*`, `list-*`, `lookup-*`, `head-*`; gcloud `list`, `describe`, `get`; az `list`, `show`. Anything else on the read capability is `E_UNSUPPORTED`. Output is forced to JSON (`--output json`, gcloud `--format=json`). Arguments that set `--profile`, `--configuration`, `--output`, or `--format` are refused so they cannot change the profile or the output shape.

A prod profile matches `prod`, `production`, and `prod-*` / `prod_*` (case insensitive), the same rule as the policy engine. `dev.cloud.mutate` is already tier 3, so it cannot list `prod_cloud_profile`. A read-shaped verb on mutate does not lower that tier. Tier 3 does not run unless `policy.allowed_tier` is at least 3. `dry_run` returns the provider, profile, operation, and resource ids and does not call the runner.

Response JSON is passed through `redact` before it is returned. The raw stdout is not logged.

## Safety checklist

- [x] `dev.cloud.mutate` declares tier 3, `dry_run`, idempotency key `dev.cloud.mutate`, and no undo because a cloud mutation has no general undo. `dev.cloud.read` is tier 0 with `dry_run` so a prod profile can be previewed.
- [x] Logs carry the id, tier, dry_run, and error code. They do not carry argv, env, tokens, or response bodies.
- [x] This package does not read a taint bit (that is T-010). A prod profile and every mutation need `policy` before the CLI runs.
- [x] No model call.
- [x] Imports stay inside this folder plus `@omnis/capability-spec`, `@omnis/shared`, `zod`, and the shell package's public export. Docker is not imported.

## Questions

- The shell executor is reused through its public export via a relative import. `bin` defaults to `aws`, `gcloud`, or `az`. A live call with that default can reach the network; tests pass a temp stub.
- `prod_cloud_profile` is declared on `dev.cloud.read`. `dev.cloud.mutate` cannot declare it because a tier-3 capability cannot raise further. Prod on a mutation still requires confirmation because the tier is already 3.
- Integrator: there is no dev-infra registry. Register `cloudTools` from `@omnis/dev-cloud`. Lockfile importer: `packages/tools/dev-infra/cloud` depending on `@omnis/capability-spec` and `@omnis/shared` at `workspace:*`, plus `zod` `^4.6.7` (already locked).
