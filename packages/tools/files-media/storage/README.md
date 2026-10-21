# `packages/tools/files-media/storage`

**Responsibility:** Folder sizes, cache allowlist cleanup, duplicate detection.

**Owning tasks:** T-113

**Workspace name:** `@omnis/files-storage`. The integrator adds this package to the lockfile. Workers do not edit `pnpm-lock.yaml`.

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. Imports `@omnis/capability-spec`, `@omnis/shared`, and `zod`.

## Capabilities

| id | tier | rungs | dry_run | undo | escalation |
|---|---|---|---|---|---|
| `files.storage.size_scan` | 0 | T0 | result echoes the call; the capability is read-only | none: read-only size scan has nothing to undo | none |
| `files.storage.cache_cleanup` | 1 | T0 | required; a dry run does not move files | `trash_<uuid>` journal under `<root>/.omnis-trash`, or a written reason when nothing was moved | `glob_delete` → 3, `path_outside_root` → 3 |
| `files.storage.dedupe` | 1 | T0 | required; a dry run does not move files | same journal when a previewed selection is applied | `glob_delete` → 3, `path_outside_root` → 3 |

Idempotency keys: `files.storage.size_scan`, `files.storage.cache_cleanup`, `files.storage.dedupe`.

`path` is the granted root. `paths` is the allowlist (cleanup) or the removal selection (dedupe). Those names are the policy engine's path keys, so `glob_delete` and `path_outside_root` match without a new trigger.

## Behaviour

- **Size scan** sums regular files under `path` (hard-linked inodes once) and returns the largest folders and files. `limit` defaults to 10. Symlinks are not followed. The scan does not read file bodies.
- **Cleanup** moves files under the allowlist into the in-root journal. It does not follow symlinks, does not touch paths outside the root, and refuses `*` or `?` before any move. Pass `undo_handle` alone to restore. A dry run returns the plan and leaves the tree in place.
- **Dedupe** groups by size, then BLAKE3 of the first 4096 bytes (or the whole file if shorter), then full BLAKE3. The prefix only drops obvious mismatches; identity is the full digest. Node crypto has no BLAKE3, so the hash is implemented in this package. The lexicographically smallest path is reported as `keep`. Nothing is removed unless the call is live, includes `paths` from that preview, and repeats `preview_token`. One copy of each group must remain. A dry run never removes files.

File bodies and secret-shaped strings are not written into explanations or logs. Logs carry counts only. The shared logger redacts the line anyway.

## Integrator

Register `storageTools` from `@omnis/files-storage` on the files-media server. This task does not edit `registry.ts`, `tasks/STATUS.md`, `docs/traceability.md`, or `packages/evals`.
