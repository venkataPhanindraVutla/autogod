# `packages/tools/files-media/convert`

**Responsibility:** Document, image, and audio/video conversion (UC-FIL-006, UC-FIL-007, UC-FIL-008). Owning task: T-112.

| Capability | Tier | Rungs | Engine |
|---|---|---|---|
| `files.convert.doc` | 1 | T0, T2 | pandoc for markdown, html, and txt; LibreOffice headless (`soffice`) for DOCX → PDF |
| `files.convert.image` | 1 | T0 | `vips`, then ImageMagick `magick` only when `vips` is not installed |
| `files.convert.av` | 1 | T0 | `ffmpeg` |

DOCX → PDF uses LibreOffice's `pdf:writer_pdf_Export` filter. Pandoc is not a fallback for that pair. The four PRD conversions are the fidelity fixtures in `src/fidelity.ts`.

`files.convert.av` also takes typed `trim`, `audio` (`replace_with` or `mix_with` plus `gain_db`) and `fade`. Extra audio paths are confined to the granted roots (`E_DENIED` otherwise). After a live run with planned properties the output is read back with `ffprobe` through the injected adapter; a mismatch returns `E_PARTIAL` with the undo handle.

ffmpeg, vips, and ImageMagick arguments are built from enums and integers. There is no free-text flag field. Paths with a URL scheme are rejected so ffmpeg cannot open the network. `hwaccel: "videotoolbox"` is opt-in.

SVG is an input format only. Writing SVG returns `E_UNSUPPORTED` because libvips does not vectorize a raster. JPEG cannot be written losslessly.

Every mutation supports `dry_run` (no output file is written), requires an idempotency key, and returns an undo journal. Filesystem paths are `source` and `dest`. Each is realpath'd against the granted roots injected into the tool before any read or write; a path outside those roots returns `E_DENIED` and is not touched. A later policy pass sees the same names and raises `path_outside_root` to tier 3. File bodies and passphrases are not written to results or logs.

Tests inject adapters. The default adapters spawn `pandoc`, `soffice`, `vips`, `magick`, and `ffmpeg` with `shell: false` and return `E_UNSUPPORTED` when the binary is missing.

Import `@omnis/capability-spec` and `@omnis/shared` once this folder is a workspace package. Until the lockfile lists it, source files import those packages and zod by relative path.
