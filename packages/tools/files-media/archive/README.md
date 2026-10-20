# `packages/tools/files-media/archive`

**Responsibility:** Create and extract archives (UC-FIL-005). Owning task: T-112.

| Capability | Tier | Rungs | Engines |
|---|---|---|---|
| `files.archive` | 1 | T0 | `bsdtar` for zip, tar, and tar.gz; `7zz` for 7z, RAR extract, and encrypted zip/7z |

RAR creation returns `E_UNSUPPORTED`. RAR extraction is supported. tar and tar.gz do not take a passphrase.

Encrypted zip uses `7zz` because `bsdtar` prompts on the terminal and the tool never attaches a tty. The passphrase is a separate adapter argument. It is not placed on the planned argv, in the tool result, or in the log line.

Mutations take an idempotency key, support `dry_run` (no archive is written; extract dry run only lists members), and return an undo journal under `.omnis-undo/` next to the output. Paths outside a granted root escalate to tier 3 via `path_outside_root`. The policy engine evaluates that trigger.

The default adapter spawns `bsdtar` or `7zz` with `shell: false`. Tests inject an adapter and do not start those binaries. A missing binary is `E_UNSUPPORTED`.

Import `@omnis/capability-spec` and `@omnis/shared` once this folder is a workspace package. Until the lockfile lists it, source files import those packages and zod by relative path.
