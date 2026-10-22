# `packages/harness/src/diagnostics`

**Responsibility:** Opt-in local diagnostics that hold no personal content.

**Owning tasks:** T-503

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. The daemon imports it by relative path; there is no package export.

## Behaviour

Off by default. `settings.diagnostics {enabled, method: click|key}` turns it on; the choice is kept in `<data dir>/diagnostics.json`. While off, nothing is written and no file is created. While on, the daemon maps task events to events in `<data dir>/diagnostics.jsonl`.

The event schema is an allowlist (strict): `kind`, `capability_id`, `tier`, `rung`, `error_code`, `duration_ms`, `count`, plus `at` and `app_version` added by the recorder. String fields are patterns (a dotted id, an `E_` code, a version), so a path, a sentence, an address or a URL cannot be stored through them. An event with any other field is dropped whole. Arguments, paths, text, transcripts, recipients and URLs are never stored.

Retention: events older than 30 days are dropped, then the oldest until the file is at most 10 MB. It runs when the file passes the cap and at most once a day otherwise.

`exportBundle()` copies the retained events to `<data dir>/exports/diagnostics-<timestamp>.jsonl`. There is no network upload; that needs the T-500 backend.

Tests use `os.tmpdir()`.
