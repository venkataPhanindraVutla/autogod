# `packages/capability-spec`

**Responsibility:** THE contract: Zod schemas for capabilities, tiers, rungs, ToolResult and errors. Imported by everyone; imports nothing internal.

**Owning tasks:** T-001

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/capability-spec`. Imports only `zod`.

## Contract

| Export | What it is |
|---|---|
| `TierSchema` | `0` read, `1` reversible, `2` moderate or external send, `3` destructive, irreversible, or external-sensitive |
| `RungSchema` | `T0`–`T5`, declared lowest first |
| `ErrorCodeSchema` | `E_UNSUPPORTED`, `E_DENIED`, `E_TIMEOUT`, `E_PARTIAL` |
| `ToolResultSchema` | `ok`, `dry_run`, `before`, `after`, `undo_handle` or `undo_unavailable_reason`, optional `error` |
| `CapabilitySchema` | `id` (`domain.verb`), `tier`, `rungs`, `dry_run`, `idempotency_key` for mutations, `tier_escalation` |
| `defineCapability` | Parses that metadata and returns it with the args schema |

`tier_escalation[].trigger` is one of the argument patterns in `ARCHITECTURE.md` §6 (`glob_delete`, `path_outside_root`, `git_force_push`, `external_recipient`, `docker_prune`, `prod_cloud_profile`). `raise_to` must be above the capability's base tier. Which arguments match a trigger is decided by the policy engine, not by this package.

A failed `ToolResult` carries `error.code` and `error.explanation`. `undo_handle` is null only together with `undo_unavailable_reason`.
