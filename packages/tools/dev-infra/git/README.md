# dev.git

Local git operations for init, branch, stage, commit, and conflict resolution. Clone, fetch, pull, sync, and push stop at an injectable remote boundary. The default boundary does not spawn `git` or `gh` and does not open a socket.

| Capability | Tier | Rungs | Mutations |
|---|---|---|---|
| `dev.git.clone` | 1 | T0 init, T1 clone and `gh` | `dry_run`, idempotency key, undo removes a marked `.git` |
| `dev.git.commit` | 1 | T0 | `dry_run`, idempotency key, undo resets, unstages, or deletes the branch |
| `dev.git.push` | 2 | T1 | `dry_run`, idempotency key, no local undo (`a published ref is not undone locally`) |
| `dev.git.resolve` | 1 | T0 | `dry_run`, idempotency key, undo restores the pre-resolution bytes |
| `dev.git.pr_create` | 2 | T1 | `dry_run`, idempotency key, no undo (`a pull request is not closed by this tool`) |
| `dev.git.pr_view` | 0 | T1 | read only |

`git push --force` is assessed with the shell's `assessCommand`. The trigger `git_force_push` raises the tier to 3. `--force-with-lease` is not that trigger. `allowed_tier` cannot lower a tier. A confirmed force push still reaches only the fake boundary.

Staging reads the worktree and refuses when the shared redactor changes the text, or when the name is `.env` (`.env.example`, `.env.sample`, and `.env.template` are allowed). The result and the log line are `a secret was detected`. The planted value is not copied.

Conflict resolution writes the chosen side, runs the test command through the shell executor, and runs `git add` only when that command exits 0.

Register from this package. There is no dev-infra registry in this task:

```ts
import { gitTools } from '@omnis/dev-git'
```

## Pull requests (T-126)

`dev.git.pr_create` and `dev.git.pr_view` run `gh` through the same injected runner and the T-120 executor. Tests use a fake runner; no real `gh` is spawned.

- `pr_create` needs `title`, `base`, `head`; `body` is optional; `draft` defaults to true. A non-draft call is the same tier and its preview says `NOT a draft`. `--fill` is never passed.
- Dry run returns the exact `argv` array (no shell string), the gh environment, and the diff summary from `git diff --numstat base...head` (files, insertions, deletions). It creates nothing. It also reports an existing open PR for head and base.
- The target is `--repo HOST/OWNER/REPO` from `git remote get-url <remote>`. A `host` argument that differs is `E_DENIED`. The remote url is never returned (it may hold credentials).
- `gh` missing is `E_UNSUPPORTED`; `gh auth status --hostname <host>` non-zero is `E_DENIED`. gh's own output is not shown. No token is set, read or passed: gh uses its credential store, with `GH_PROMPT_DISABLED=1 GH_PAGER=cat NO_COLOR=1`.
- Idempotency: the same key replays the first result; a new key first runs `gh pr list --head --base --state open --json url,number` and returns the existing PR without creating a second one. Undo is not available (written reason). `after` is a `gh pr view --json` read-back.
- `title` and `body` may be built from issue, web or email text. capability-spec has no field to mark an argument as taint-sensitive, so none is declared; the harness taint gate must treat them as tier >= 2 arguments. `pr_view` returns the remote title tagged `untrusted: true, source: tool_output`.
- The shell policy matches `*`, `?`, `-f` and `/` on the raw command string. For gh commands every token is built here and single-quoted, so those three triggers are approved for gh only (`GH_DATA_POLICY`); the repo-in-roots check still applies.

Acceptance: `dry run creates nothing and shows the full plan`, `failure path: gh missing is E_UNSUPPORTED...`, `failure path: unauthenticated gh is E_DENIED...` (all in `pr.test.ts`); CMP-004 alignment in `phase2-alignment.test.ts`.

## Safety

- Tiers, rungs, `dry_run`, idempotency keys, before/after, and undo come from the capability contract. Error codes are only `E_UNSUPPORTED`, `E_DENIED`, `E_TIMEOUT`, and `E_PARTIAL`.
- Logs are `ok`, `dry_run`, `code`, and `tier`. Idempotency stores a sha256 of the arguments, not the arguments.
- No model call. No harness import. The shell is used through `assessCommand` and `executeShell`.
- Network clone and every push, fetch, pull, and sync are fake. Tests use temp directories only.

## Acceptance

| Box | Test |
|---|---|
| Force push is tier 3 | `Force push is tier 3` |
| a detected secret blocks staging | `a detected secret blocks staging` |
| conflict flow runs tests before staging | `conflict flow runs tests before staging` |

Commits use the user's own git identity and hooks. `dev.git.commit` and `dev.git.resolve` (finalize) read `git config user.name` and `user.email` first and return `E_DENIED` when either is unset; they never pass `-c user.*` or skip hooks. A failing hook returns `E_DENIED` (or `E_PARTIAL` for resolve) with a redacted, truncated summary of its output, and the commit is not retried. The executor timeout bounds the whole commit, hooks included.

Failure paths: `failure path: clone returns E_UNSUPPORTED when git is missing`, `failure path: commit returns E_UNSUPPORTED when the directory is not a repository`, `failure path: push returns E_UNSUPPORTED when the remote is refused`, `failure path: resolve does not stage when tests fail`.

## Questions

- Traceability lists one rung per capability (`dev.git.clone` T1, `dev.git.commit` T1, `dev.git.push` T1, `dev.git.resolve` T0). This package follows the ladder: local git is T0, and anything that would talk to a remote is T1 and is not executed. The recall fixture's commit tier and push rung differ from that ladder. This task cannot edit traceability.
- `pnpm-lock.yaml` has no importer for this package. Frozen install will not add it. The importer to add, without other dependency changes:

```yaml
  packages/tools/dev-infra/git:
    dependencies:
      '@omnis/capability-spec':
        specifier: workspace:*
        version: link:../../../capability-spec
      '@omnis/shared':
        specifier: workspace:*
        version: link:../../../shared
```

- Zod is not a direct dependency. Argument parsing is local so a commit message cannot be echoed by a schema error. Capability metadata still goes through `defineCapability`.
- `tasks/STATUS.md` and `docs/traceability.md` are not edited here.
- The default remote returns `E_UNSUPPORTED` / `this tool does not contact a remote`.
