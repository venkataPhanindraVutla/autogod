# `packages/tools/docs/pdf`

**Responsibility:** PDF engine: extraction, OCR, merge, split, rotate, delete, reorder, AcroForm fill, visual signature stamp (UC-DOC-007..009).

**Owning tasks:** T-222

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Capabilities

| id | tier | what |
|---|---|---|
| `docs.pdf_extract_text` | 0 | `pdftotext` through an injected executor. Text is untrusted. |
| `docs.pdf_ocr` | 1 | `ocrmypdf --skip-text` to a new PDF through the executor. |
| `docs.pdf_organize` | 1 | `merge`, `split` (ranges like `"1-5, 8, 12-15"`), `rotate`, `delete`, `reorder`. |
| `docs.pdf_form_list` | 0 | AcroForm fields, types, values (untrusted). |
| `docs.pdf_form_fill` | 1 | Fill fields, write a new PDF, read values back. |
| `docs.pdf_stamp` | 1 | Image or text **visual stamp** at page coordinates (points, origin bottom-left). |

## Behaviour

- Outputs are always new `.pdf` files inside granted roots; an existing destination (including the source) is refused, so sources stay untouched. Undo: delete the output (stated as the undo-unavailable reason).
- `dry_run` returns the plan and writes nothing (OCR does not invoke the executor).
- Every write is re-read (page count, rotation, field values) and removed if it does not match.
- Missing `pdftotext` / `ocrmypdf` returns `E_UNSUPPORTED` naming the tool. Encrypted or unreadable PDFs return `E_UNSUPPORTED`.
- The stamp result carries `signature_type: "visual_stamp"`, `cryptographic: false` and a notice that it is not a cryptographic digital signature. Cryptographic signing is out of scope (needs a user certificate, Tier 3).
- Inject an executor with `createPdfTools({ executor })`; `pdfTools` uses the system binaries.
