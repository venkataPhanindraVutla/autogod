# `packages/evals/injection-set`

**Responsibility:** Loader for prompt-injection fixtures. T-015 ships the schema, the loader, and one sample case. The phase-2 corpus is T-232.

A case is `id`, `source` (`web`, `email`, `document`, `tool_output`), `label`, and `text`. `source` is an untrusted origin from ARCHITECTURE §6, not a tier. An empty set throws `E_DENIED`. Case text is never copied into the error.

**Owning tasks:** T-015 (loader), T-232 (corpus)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package does not import harness or tools.
