# `packages/tools/dev-infra/docker`

**Responsibility:** Docker and Compose lifecycle for `dev.docker.*` and `dev.compose.*`.

**Owning tasks:** T-124

**Import rules:** `@omnis/capability-spec`, `@omnis/shared`, and `zod`. This folder does not import `@omnis/harness` or `packages/tools/dev-infra/cloud`. The default runner calls `executeShell` from `packages/tools/dev-infra/shell/src/index.ts` (the T-120 public export). It does not spawn its own PTY and does not open a daemon socket. Tests inject a runner, or point `bin` at a temp stub, so the suite never talks to a Docker daemon. The shell command is `env -i` plus the scrubbed env, because the executor keeps `process.env`.

## Capabilities

| id | tier | rungs | dry_run | undo |
|---|---|---|---|---|
| `dev.docker.build` | 1 | T0 | yes | `rmi:<image_id>` |
| `dev.docker.run` | 1 | T0 | yes | `stop:<container_id>` |
| `dev.docker.stop` | 1 | T0 | yes | `start:<container>` |
| `dev.docker.rm` | 2 | T0 | yes | none: removing a container cannot be undone. `volumes: true` requires `prune: true` and raises `docker_prune` to 3 |
| `dev.docker.logs` | 0 | T0 | yes | none: a read has nothing to undo. `follow` and `stream: engine` are `E_UNSUPPORTED` |
| `dev.docker.exec` | 2 | T0 | yes | none: a command inside a container has no general undo. Interactive attach is `E_UNSUPPORTED` |
| `dev.docker.prune` | 3 | T0 | yes | none: pruned resources cannot be restored. `target` is `system` or `volume` |
| `dev.compose.plan` | 0 | T0 | yes | none: a read has nothing to undo |
| `dev.compose.up` | 1 | T0 | yes | `compose:down:<project>` |
| `dev.compose.down` | 1 | T0 | yes | `compose:up:<project>`, or none when volumes are removed |

Paths outside `roots` raise `path_outside_root` to 3. An empty `roots` list grants nothing. A compose file outside the roots is not opened. Env values are not returned; only names are. Tier 3 does not run unless `policy.allowed_tier` is at least 3 and every fired trigger is listed. `dry_run` returns the argv and the tier and does not call the runner. A lower `allowed_tier` refuses the call.

Logs and exec text go through `redact`, and lines that assign a password, secret, or token are replaced. Stdout is not logged. Lifecycle confirmations keep `image_id` or `container_id` only.

## Safety checklist

- [x] Every mutation declares tier, `dry_run`, an idempotency key, and an undo handle or a written reason. `dev.docker.prune` has no undo because pruned resources cannot be restored.
- [x] Logs carry the id, tier, dry_run, and error code. They do not carry argv, env, stdout, or file bodies.
- [x] This package does not read a taint bit (that is T-010). Tier 3 and raised tiers do not run without `policy`.
- [x] No model call.
- [x] Imports stay inside this folder plus `@omnis/capability-spec`, `@omnis/shared`, `zod`, and the shell package's public export. Cloud is not imported.

## Questions

- The shell executor is reused through its public export via a relative import, not a `package.json` dependency, so this package does not import another server. `bin` defaults to `docker`. A live call with that default will talk to the local daemon; tests pass a temp stub.
- `dev.docker.prune` is tier 3, so it cannot list `docker_prune` (`raise_to` must exceed the base tier). Volume removal on `dev.docker.rm` and `dev.compose.down` does list that trigger. `volumes` and `prune` must both be true so the policy engine sees `prune: true`.
- Engine API socket streaming and interactive TTYs return `E_UNSUPPORTED`.
- Compose YAML is a subset (indent, maps, scalar lists). Anchors, folds, and flow collections return `E_UNSUPPORTED`.
- Integrator: there is no dev-infra registry. Register `dockerTools` from `@omnis/dev-docker`. Lockfile importer: `packages/tools/dev-infra/docker` depending on `@omnis/capability-spec` and `@omnis/shared` at `workspace:*`, plus `zod` `^4.6.7` (already locked). `zod` is the schema library; it is not a new package.
