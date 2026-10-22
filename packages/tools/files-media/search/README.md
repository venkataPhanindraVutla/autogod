# `packages/tools/files-media/search`

**Responsibility:** Spotlight (`mdfind`) metadata search on macOS, `plocate` / `locate` / `fd` / `rg --files` on Linux, and ripgrep / ripgrep-all content search for UC-FIL-001.

**Linux listing (T-411):** `plocate`, then `locate`, then `fd` (`fdfind` on Debian), then `rg --files`, all NUL separated and run with an argv. An index answer that is empty or failed is checked by a walk when one is installed; a walk's answer is final. Size and dates come from `stat`. `author` is `E_UNSUPPORTED` on Linux (no author metadata). None of the four installed: `E_UNSUPPORTED` naming what to install.

**Windows listing (T-401):** Everything's `es.exe` (`-n <limit> /a-d "<root>\"`), then Windows Search through the helper's `search.query`, then `rg --files`, with the same "empty or failed index is checked by a walk" rule as Linux. Paths compare case-insensitively with either separator. Size and dates come from `stat`; `author` is `E_UNSUPPORTED` on Windows. More than 50 000 files from an index is `E_PARTIAL`. None of the three available: `E_UNSUPPORTED` naming what to install.

**Owning tasks:** T-110

**Capability:** `files.search.query` · tier 0 · rung T0 · read-only.

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Arguments

`path` is an absolute directory. `roots` lists the granted directories. After `realpath`, `path` must sit inside one of those roots; otherwise the call returns `E_DENIED` and does not list, read, or spawn `rg` / `rga`. A directory entry that is a symlink is realpath'd before its target is listed or read. If that target is outside the grant, the call returns `E_DENIED` and does not readdir, read, or search it. Relative paths and `~` return `E_UNSUPPORTED` so the process working directory is never searched. At least one of `name`, `content`, `extension`, `author`, `min_bytes`, `max_bytes`, `created_after`, `created_before`, `modified_after`, `modified_before` is required.

| Filter | Behaviour |
|---|---|
| `name` | Filename glob (`*` and `?` only), case-insensitive, no slashes |
| `extension` | Final suffix, case-insensitive, no leading dot |
| `author` | Case-insensitive exact match against any Spotlight author |
| `min_bytes` / `max_bytes` | Inclusive size range |
| `created_*` / `modified_*` | Inclusive ISO-8601 instants |
| `content` | Case-sensitive ripgrep regex. Not sent to `mdfind` |

Date, size, and author filters are applied to the file list after `mdfind`. Content search runs only on files that already passed those filters. PDF and DOCX go to `rga`; other files go to `rg`. Both are invoked with `shell: false`, `-e`, and `--`. If `rga` or `rg` is missing, the call returns `E_UNSUPPORTED` and does not read the documents another way.

Results are paths, metadata, and matching lines (capped at 200 characters and 50 lines per file). Snippets pass through `redact`. Logs record a count or an error code only.

`undo_handle` is null because a read has nothing to undo. Tier stays 0. `dry_run` is false on the capability. A dry-run call still echoes `dry_run: true` and does not write. `tier_escalation` is `path_outside_root` → 3, and the directory argument is named `path` because that is the name the policy matcher reads. The tool still returns `E_DENIED` itself when `path` is outside `roots`.

## Layout

`filesSearch` is the tool definition. `createFilesSearch(host)` takes a `SearchHost`. The default host is `createCliHost(createProcessRunner())`. Tests use `createFixtureHost`, which walks a temp directory and extracts PDF (FlateDecode) and DOCX (`word/document.xml`) text itself. That host is the stand-in for Spotlight and rga. It is not installed as a fallback on the CLI host.

This folder is not a lockfile importer, so `@omnis/capability-spec`, `@omnis/shared`, and zod are imported by relative path. The integrator adds a workspace package here (dependencies on those two packages plus the existing zod pin), points the imports at the package names, and registers `filesSearch` on the files-media server. `tasks/STATUS.md`, `docs/traceability.md`, and `packages/evals` are outside this lane.
