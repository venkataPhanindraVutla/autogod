# `packages/tools/dev-infra/shell`

**Responsibility:** PTY executor and command-policy parser for `dev.shell.run`.

**Owning tasks:** T-120

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package imports `@omnis/capability-spec`, `@omnis/shared`, and `zod`. It does not import `@omnis/harness`. The escalation match in `src/match.ts` is a local copy of `packages/harness/src/policy/match.ts` (ADR-0002).

## Capability

| Field | Value |
|---|---|
| id | `dev.shell.run` |
| tier | 2 |
| rungs | T0 |
| dry_run | true |
| idempotency_key | `dev.shell.run` (per-call key is still required for a live run) |
| undo | null, reason `a shell command has no general undo`. A background job's undo handle is `pgid:<shell-pid>` so the group can be killed. |
| tier_escalation | every `ESCALATION_TRIGGERS` entry, `raise_to: 3` |

A live run with no idempotency key returns `E_UNSUPPORTED`. `dry_run` parses and classifies and does not spawn.

## Command policy

The command is parsed before any spawn. A parse failure (unclosed quote, heredoc, trailing `&&`) returns `E_DENIED` and does not spawn.

`rm -rf` (recursive and force, including `-rf` / `-fr` and a later `rm` word after `sudo` / `command` / `env`) whose operand resolves to a system path is `E_DENIED` even when `policy.allowed_tier` is 3. System paths are `/`, `/System`, `/usr`, `/bin`, `/sbin`, `/etc`, `/var`, `/private/etc`, `/private/var`, `/Library`, `/Applications`, `/dev`, `/opt`, `/cores`, `/boot`, `/Volumes`. Not system: `/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`.

Escalation uses the copied contract rules. With no `policy` argument the approved ceiling is the base tier (2), so a raised trigger is refused:

| Trigger | Same match as the harness |
|---|---|
| `glob_delete` | any argument string contains `*` or `?` |
| `git_force_push` | `force: true` is not a shell field; a `--force` or `-f` token matches. `--force-with-lease` does not |
| `path_outside_root` | `cwd` and path-like words or redirects fall outside every granted root. An empty root list means every path is outside |
| `prod_cloud_profile` | `prod` / `production` / `prod-*`, including `--profile` |
| `docker_prune` | `docker system prune` |
| `external_recipient` | only when a recipient field is present. The shell schema has no recipient field, so a command string alone does not fire it |

`policy.allowed_tier` must be at least the raised tier and `policy.triggers` must name every trigger that fired. A lower `allowed_tier` does not lower the decision.

## Executor

`/usr/bin/python3` opens a pty. `/bin/zsh -f -c` runs the original command (`-f` skips rc files). stdout is the pty, stderr is a pipe, and the exit code is the shell's. `onStream` receives chunks while the process is running. `timeout_ms` sends `SIGKILL` to python's process group and to the shell's process group (the shell called `setsid`). A background run returns once the shell pid is known; the same deadline still kills the group.

Logs go through `createLogger` and carry the error code, tier, and trigger names. The command text, stdout, and stderr are not logged.

**Windows (T-401).** The shell is Git for Windows' `bash.exe` (`%ProgramFiles%\Git\bin\bash.exe`, also `ProgramW6432`, `ProgramFiles(x86)` and `%LOCALAPPDATA%\Programs\Git`, else a `bash.exe` on PATH that is not the WSL launcher in System32 or WindowsApps), started as `bash.exe --noprofile --norc -c <command>` through the helper's ConPTY `--pty`, so the parsed bash policy is what runs. The first stdout line of the helper is `{"pty_pid":N}` (there is no fd 3); the rest is terminal output, which is reduced to plain text (control sequences stripped, CRLF to LF), and ConPTY merges stderr into stdout. A timeout ends the helper's tree with `taskkill /T /F`. No Git Bash: `E_UNSUPPORTED` with the install hint (`winget install --id Git.Git -e`). No helper: `E_UNSUPPORTED` naming `OMNIS_NATIVE_HELPER` (there is no python fallback). PowerShell is not run: no policy parser exists for it.

## Safety checklist

- [x] `dev.shell.run` declares tier 2, `dry_run`, idempotency key `dev.shell.run`, and `undo_handle: null` because a finished shell command has no general undo. Background jobs return `pgid:<pid>`.
- [x] Logs and error explanations do not include the command, stdout, stderr, or secret text.
- [x] This package does not read tainted input and does not add a taint field (that is T-010). A tier-3 escalation is refused unless `policy` names it.
- [x] No model call.
- [x] Imports are `@omnis/capability-spec`, `@omnis/shared`, and `zod`.

## Questions

- The brief asks for tree-sitter bash. Those packages are not in the lockfile, and this lane cannot add npm dependencies. `src/parse.ts` is a bash word and list grammar, not tree-sitter. Add `tree-sitter` and `tree-sitter-bash` if the review requires the library.
- `node-pty` is not a dependency. The pty comes from `/usr/bin/python3`. If that binary is missing the call returns `E_UNSUPPORTED`.
- Seatbelt is named in `ARCHITECTURE.md` §6 and is not an acceptance checkbox. No sandbox profile was added.
- `external_recipient` has no shell argument to attach an address to, so it does not fire from the command string.
- Integrator: this workspace package is not in `pnpm-lock.yaml`. Dependencies are `workspace:*` for `@omnis/capability-spec` and `@omnis/shared`, plus `zod` (already in the lockfile). Regenerate the lockfile once. Do not merge until gate 0. `tasks/STATUS.md`, `docs/traceability.md`, and `packages/evals` are outside this folder.
