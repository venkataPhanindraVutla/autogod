# `packages/tools/files-media/archive`

**Responsibility:** Create and extract archives (UC-FIL-005). Owning task: T-112.

| Capability | Tier | Rungs | Engines |
|---|---|---|---|
| `files.archive.run` | 1 | T0 | `bsdtar` for zip, tar, and tar.gz; `7zz` for 7z, RAR extract, and encrypted zip/7z |

RAR creation returns `E_UNSUPPORTED`. RAR extraction is supported. tar and tar.gz do not take a passphrase.

Encrypted zip uses `7zz` because `bsdtar` prompts on the terminal and the tool never attaches a tty. The passphrase is a separate adapter argument. It is not placed on the planned argv, in the tool result, or in the log line.

Mutations take an idempotency key, support `dry_run` (no archive is written; extract dry run only lists members), and return an undo journal under `.omnis-undo/` next to the output. Create paths are `dest` and `source` (one path or an array of packed files). Extract paths are `source` and `destination`. `source` is a policy path key, so packed inputs raise `path_outside_root`. Each path, including extracted members, is realpath'd against the granted roots injected into the tool before any read or write. A path outside those roots returns `E_DENIED` and is not touched. Policy already scans those argument names and raises `path_outside_root` to tier 3.

The default adapter spawns `bsdtar` or `7zz` with `shell: false`. Tests inject an adapter and do not start those binaries. A missing binary is `E_UNSUPPORTED`.

Import `@omnis/capability-spec` and `@omnis/shared` once this folder is a workspace package. Until the lockfile lists it, source files import those packages and zod by relative path.
