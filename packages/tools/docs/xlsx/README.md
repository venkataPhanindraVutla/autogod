# `packages/tools/docs/xlsx`

**Responsibility:** XLSX engine with LibreOffice recalculation.

**Owning tasks:** T-221 (UC-DOC-003..006)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. Imports only `@omnis/capability-spec`, `@omnis/shared`, `zod` and `exceljs`.

## Capabilities

| id | tier | what |
|---|---|---|
| `docs.xlsx.read` | 0 | sheets, a cell range, formulas, stored formula errors. Cell text is returned with `untrusted_content: true`. |
| `docs.xlsx.write` | 1 | `create` a workbook; `create_sheet`, `write_range` (typed cells), `format_range` (widths, alignment, borders, fills, number formats) |
| `docs.xlsx.formula` | 1 | `set_formula` (SUM, AVERAGE, VLOOKUP, XLOOKUP, INDEX/MATCH, IF, COUNTIF and a fixed allowlist) |
| `docs.xlsx.pivot` | 1 | `sort`, `filter` (autofilter plus hidden rows), `pivot_summary` |
| `docs.xlsx.chart` | 1 | `add_chart`: bar, line, pie, area, scatter with title, legend and axis titles |
| `docs.xlsx.recalc` | 1 | LibreOffice headless recalculation and formula error report |

All mutating capabilities take `dry_run` (returns `planned_changes`, writes nothing), an idempotency key, and `path_outside_root` escalation to tier 3 (out-of-root paths are refused with `E_DENIED`). Every write copies the previous file into `backup_dir` first and returns an `undo_handle`; pass it back as `undo_handle` (with no `operations`) to restore. An undo is itself backed up, so it can be undone.

## Recalculation

exceljs does not evaluate formulas, and this engine never stores or reports a value it did not get from LibreOffice. `docs.xlsx.recalc` runs `soffice --headless --convert-to xlsx` through an injected `SofficeExecutor`, reads the result back and returns `formula_errors` (`#N/A`, `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#NULL!`, `#NUM!`) with sheet, cell and formula. `apply: false` (default) leaves the file untouched; `apply: true` replaces it with the recalculated copy after a backup. Without LibreOffice the result is `E_UNSUPPORTED` saying so. Stored formula results are cleared on every edit and before recalculation so stale numbers are never shown or kept.

## Charts

exceljs cannot write charts. Chart parts (`xl/charts`, drawing, relationships, content types) are added to the saved package by `chart-inject.ts` with a small zip reader/writer built on `node:zlib`, because the brief allows no other npm package.

## Limits to know

- **Pivot tables:** true pivots are not writable. `pivot_summary` writes a static table whose first cell reads `static summary, not a pivot table`.
- **Charts and pivots are dropped by exceljs when it re-saves a workbook.** A workbook that already holds charts, pivot tables or slicers accepts only `add_chart`; cell edits are refused with `E_UNSUPPORTED` rather than silently losing them. Make cell edits first, charts last.
- `sort` moves values only (styles stay in place) and refuses ranges with formulas or merged cells.
- Formulas outside the allowlist (WEBSERVICE, HYPERLINK, INDIRECT, ...) and references into other workbooks are refused because formula text may originate from untrusted documents.
- Chart rendering was verified structurally (well-formed parts, correct relationships). Visual rendering needs a manual check in Excel or LibreOffice; the opt-in real-soffice test runs only when `soffice` is on PATH.
