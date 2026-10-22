# `packages/tools/docs/docx`

**Responsibility:** DOCX engine (UC-DOC-001, UC-DOC-002). File-level only: it edits the OOXML package, it does not drive Word.

**Owning tasks:** T-220

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. Imports `@omnis/capability-spec`, `@omnis/shared`, `docx`, `jszip`, `zod`.

## Capabilities (all tier 1, rung T0, `dry_run`, `path_outside_root` raises to 3)

| id | does |
|---|---|
| `docs.docx.create` | Build a DOCX from blocks: headings, paragraphs (runs with bold/italic/underline), bulleted and ordered lists, tables, images, page breaks. |
| `docs.docx.edit` | Ordered operations: `find_replace` (optionally tracked), `add_comment`, `tracked_insert`, `tracked_delete`, `accept_changes`, `reject_changes` (filter by author or ids). |
| `docs.docx.undo` | Reverse one create or edit from its `undo_handle`. |

## Safety

- Paths (source, `output_path`, `backup_dir`, image paths) resolve inside the granted `roots`, following symlinks; escapes return `E_DENIED`.
- A write over an existing file first copies it to `<dir>/.omnis-versions/name.vN.docx` (or `backup_dir`), never overwriting a version. Create refuses an existing file unless `overwrite` is set.
- Undo handle = journal in the versions directory. Undo refuses if the file changed since the write, and keeps a copy of what it replaces.
- `dry_run` runs the full edit in memory and returns the change list; nothing is written.
- Output is validated (every XML part re-parsed) before writing and read back from disk afterwards; a read-back mismatch returns `E_PARTIAL`.
- Document text is untrusted. Change lists carry at most 80-character excerpts; logs carry no text. Packages are bounded (size, entry count), DOCTYPE is refused.

## Edit behaviour and limits

- Find and replace works over text spread across runs. The replacement takes the first matched run's formatting; text outside the match keeps its own. Zero-width markers (bookmarks, comment ranges) do not break a match.
- Hyperlinks, fields, drawings and existing tracked changes act as barriers: matches never cross them and their content is not rewritten.
- Only `word/document.xml` body text is searched (not headers, footers, footnotes).
- Accept/reject covers insertions, deletions, paragraph-mark changes and `*PrChange` formatting changes. Moves and table-cell revisions are left in place and reported as skipped.
