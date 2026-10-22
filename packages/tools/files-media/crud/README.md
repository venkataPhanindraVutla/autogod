# `packages/tools/files-media/crud`

**Responsibility:** Trash-based delete, a deterministic rename rule engine, an undo journal, and permission changes. Capability ids are `files.crud.run`, `files.crud.rename_batch`, and `files.crud.set_permissions` (UC-FIL-002, UC-FIL-003, UC-FIL-004).

**Owning tasks:** T-111

**Workspace name:** `@omnis/files-media-crud`. Imports `@omnis/capability-spec`, `@omnis/shared`, and `zod`.

## Capabilities

Each capability is tier 1, rung T0, `dry_run: true`, with `idempotency_key` on the definition. A live call without an idempotency key is refused. The same key and arguments return the cached result. `tier_escalation` is `path_outside_root` → 3. Paths are confined to `roots` and a symlink whose target leaves those roots is refused. Glob characters in a path are not expanded.

| Id | What a live call does | Undo |
|---|---|---|
| `files.crud.run` | `mkdir`, `write`, `read`, `copy`, `move`, `duplicate`, `rename`, `trash` | Journal handle, except `read` (nothing to undo) |
| `files.crud.rename_batch` | Applies one rule to the direct child files of `path` | Restores the previous names |
| `files.crud.set_permissions` | Reads or sets POSIX mode and the hidden flag (macOS `UF_HIDDEN`, Linux leading dot, Windows the Hidden attribute through `attrib +h` / `-h`) | Restores the previous mode and flag |

`dry_run: true` returns `before` / `after` and does not create, rename, trash, or chmod. Delete moves the directory entry into `trash_dir` (both must sit inside a granted root). This package does not call the system Trash and does not unlink. Permanent delete, ACL edits, ownership changes, and image `date_taken` / `resolution` return `E_UNSUPPORTED`. `set_permissions` reads the file back after the change; a mode or flag that did not take returns `E_PARTIAL`.

## Rename rule

One rule for the whole directory. Code-unit sort. `{index}` starts at `start` (default 1) and pads when `pad` is set. Tokens: `{stem}`, `{ext}`, `{name}`, `{index}`, `{size}`, `{mtime}` (`YYYYMMDD` UTC). Without a template the order is regex replace on the filename, then prefix, then suffix on the stem. A template is the whole new filename and is not combined with the other fields.

## Safety checklist

- Mutating capabilities declare tier 1, `dry_run`, an idempotency key, and an undo handle. Reads and queries set `undo_handle` null with a reason.
- Logs are action, dry-run, ok, and error code. File bodies are not logged. Explanations are fixed phrases passed through `redact`.
- Paths outside `roots` are refused in the tool. Taint policy stays in the harness.
- No model calls.
- Imports are `@omnis/capability-spec`, `@omnis/shared`, `zod`, and `node:`.

## Integrator

Register `crudTools` from this package. Do not add a files-media registry in this task. Golden tasks for FIL-002, FIL-003, and FIL-004 belong in `packages/evals`. The `trash` npm package is not a dependency: the caller passes `trash_dir`.
