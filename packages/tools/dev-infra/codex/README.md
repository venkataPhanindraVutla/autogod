# `packages/tools/dev-infra/codex`

**Responsibility:** IDE open, ripgrep search and replace, LSP or ast-grep refactor, and a Codex worker confined to a git worktree.

**Owning tasks:** T-125

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This folder imports `@omnis/capability-spec` and `@omnis/shared` through relative paths (it is not a lockfile importer yet) and the dev-infra shell public export `executeShell`. It does not import `@omnis/harness`, another tool server, or a model SDK.

## Capabilities

| id | tier | rungs | dry_run | idempotency_key | undo | escalation |
|---|---|---|---|---|---|---|
| `dev.ide.open` | 1 | T0 | yes | `dev.ide.open` | session id from the injected launcher, or null when nothing launched | `path_outside_root` → 3 |
| `dev.search.replace` | 1 | T0 | yes | `dev.search.replace` | journal of the previous bytes | `path_outside_root` → 3 |
| `dev.code.refactor` | 1 | T0 | yes | `dev.code.refactor` | journal of the previous bytes | `path_outside_root` → 3 |
| `dev.codex.exec` | 1 | T0 | yes | `dev.codex.exec` | journal of created and overwritten files | `path_outside_root` → 3 |

A live call without an idempotency key returns `E_UNSUPPORTED`. The same key and the same arguments return the stored result and do not apply again. A different argument set for that key is `E_DENIED`. No argument can lower a tier: the schemas are strict and reject a `tier` field, and a path outside the granted roots is refused.

`before` / `after` carry relative paths, match counts, and SHA-256 digests. They do not carry file bytes, the search pattern, the replacement, or the worker task. Logs carry the error code, dry_run, and counts only.

## Behaviour

`dev.ide.open` accepts editors `code` and `idea`. Any other editor is `E_UNSUPPORTED`. The default launcher does not start a process and returns `E_UNSUPPORTED` (`this build does not launch an IDE`). `dry_run` returns the planned editor and a path relative to a granted root and does not call the launcher. A connected launcher is injected in tests; its session id is the undo handle.

`dev.search.replace` runs `rg --json -n -e <pattern> .` with argv, not a shell. Ripgrep's own regex and gitignore rules decide the matches. `dry_run` plans the replacement and writes nothing. Apply is all-or-nothing. A missing `rg` is `E_UNSUPPORTED`. This tool is text search and replace. It is not used for refactors.

`dev.code.refactor` renames the identifier under a 1-based cursor. The engine kind must be `ast-grep` or `lsp`. A text engine is `E_UNSUPPORTED`. ast-grep is invoked as `ast-grep run --pattern <identifier> --lang <lang> --json=stream .` (or `sg`). String and comment kinds are dropped. Ranges whose text is not the old identifier are refused. If neither ast-grep nor an injected language server is available, the result is `E_UNSUPPORTED` and the file is unchanged.

`dev.codex.exec` asks `git rev-parse` through `executeShell` whether the directory is a git worktree root. The default worker does not call a model or the Codex CLI and returns `E_UNSUPPORTED`. Edits from a connected worker are relative paths. One path outside the worktree, including a symlink that leaves it, refuses the whole batch and writes nothing. `dry_run` returns digests and writes nothing.

Undo journals live in a caller-supplied directory inside the granted roots and outside the tree being changed. Journal files are mode `0600`. The handle is `undo_<uuid>`.

## Integrator registry

There is no dev-infra `registry.ts` in this lane. Register:

```
server.add(ideOpen)        // dev.ide.open
server.add(searchReplace)  // dev.search.replace
server.add(devRefactor)    // dev.code.refactor
server.add(codexExec)      // dev.codex.exec
```

## Lockfile importer

Do not add this folder to `pnpm-lock.yaml` from this lane. When the integrator creates the workspace package, dependencies are only:

```
@omnis/capability-spec: workspace:*
@omnis/shared: workspace:*
```

Zod stays the copy already pinned by `@omnis/capability-spec`. No new npm package.

## Safety checklist

- [x] Each capability is tier 1, declares `dry_run`, an idempotency key, and an undo handle when a change is applied. `dry_run` and a refused call use a null handle with `undo_unavailable_reason`.
- [x] Logs, errors, and results do not include secrets, task text, or file bodies.
- [x] Paths outside a granted root are refused. Worker edit paths are confined to the git worktree before any write. The task string is not used as a path.
- [x] No model call and no model SDK. The IDE and Codex boundaries are injected. The defaults return `E_UNSUPPORTED`.
- [x] Imports are capability-spec, shared, this folder, and the dev-infra shell public export.

## Tests

`src/acceptance.test.ts` covers the contract, one failure path per capability, `Refactors use LSP or ast-grep, never text replace`, and `Codex worker can write only inside its worktree`. Fixtures are temp directories. The tests do not launch `code` or call a model API.

## Questions

- `dev.codex.exec` is not a row in `docs/traceability.md` (UC-DEV-001..003 map to the other three ids). The goal requires the worker, so the id follows `codex exec`.
- Ripgrep and ast-grep are argv spawns. Sending the pattern through `executeShell` would hit `glob_delete` whenever the pattern contains `*` or `?`. Git worktree checks use `executeShell`.
- `tasks/STATUS.md` is integrator-owned and was not edited. `docs/traceability.md` rows for UC-DEV-001..003 are marked implemented. Golden tasks stay with T-132.
- The default IDE and Codex boundaries do not pretend an IDE or a model ran.
