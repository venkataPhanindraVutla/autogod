# `packages/tools/dev-infra/env`

**Responsibility:** Managed profile blocks, mise, package managers, Homebrew.

**Owning tasks:** T-121

**Import rules:** `@omnis/capability-spec`, `@omnis/shared`, and `zod`. The shell is the T-120 public module `packages/tools/dev-infra/shell/src/index.ts` (`executeShell`). This package does not import `@omnis/harness` and does not declare a dependency on `@omnis/dev-shell`.

## Capabilities

| id | tier | rungs | undo |
|---|---|---|---|
| `dev.env.set` | 1 | T0 | journal of the profile bytes. Edits stay inside `# >>> omnis env >>>` … `# <<< omnis env <<<`. |
| `dev.env.runtime` | 1 | T0 | journal of mise pin files, or removal of a virtualenv this call created. `global`, conda, nvm, pyenv, and rbenv are refused. |
| `dev.pkg.install` | 1 | T0 | journal of the project manifests. pip runs only inside a virtualenv. gem, composer, and go are refused. |
| `dev.sys.install` | 2 (3 for a Linux install, upgrade or remove) | T0 | macOS: Homebrew install journals the formula list and undo uninstalls it; apt, dnf, winget and choco return `E_UNSUPPORTED`. Linux: `apt-get` or `dnf` through `pkexec` at tier 3 (root), `dpkg -s` / `rpm -q` for a query, undo removes what an install journaled; homebrew, winget and choco return `E_UNSUPPORTED`. |

**Windows (T-401).**
- `dev.env.set` with `target: "registry"` edits `HKCU\Environment` through the helper's `env.user.read` and `env.user.write` (machine variables are never touched). A write is read back, then running programs are told (`WM_SETTINGCHANGE`). The previous value is saved before a change in the journal as `registry.json` (mode 0600) and `undo` restores or deletes it. `PATH` (the name `Path` too) is changed only by `append`, which prepends one absolute drive path once and keeps the expandable type; `set` and `clear` on it are `E_DENIED`. Results name keys; `inspect` lists a value only for `PATH`-style names. The optional PowerShell profile block was not built.
- `dev.sys.install` with `manager: "winget"` runs `winget list|install|upgrade|uninstall --id <id> -e` through the dev shell (Git Bash). The optional `scope` is `user` (default, tier 2) or `machine` (UAC, tier 3, refused without `policy.allowed_tier` 3, and so is its undo). An install journals the ids and the scope; undo uninstalls them. `choco` and the other managers are `E_UNSUPPORTED`.

Every mutation has `dry_run`, idempotency key equal to the capability id, and `path_outside_root` → tier 3. A live call needs its own idempotency key. Logs are the action, tier, dry_run, ok, and error code.

`dev.sys.install` with `manager: "script"` is a curl pipe to `sh`. The effective tier is 3. A missing `policy`, or `policy.allowed_tier` below 3, is `E_DENIED` (`curl-pipe-to-shell is tier 3 and was not confirmed`) and does not spawn. The script URL is not copied into the result or the log. A piped install has no undo snapshot.

## Safety checklist

- [x] Mutations declare tier, `dry_run`, an idempotency key, and an undo handle, except a piped installer (`a pipe-to-shell installer has no undo snapshot`) and reads (`a read has nothing to undo`).
- [x] Logs and results omit profile bytes, script URLs, command text, and executor stdout.
- [x] A tier ≥2 call is built from typed fields. A pipe does not run until `policy.allowed_tier` is 3. `allowed_tier` below the capability tier is refused.
- [x] No model call.
- [x] Imports stay inside dev-infra plus `capability-spec`, `shared`, and `zod`.

## Questions

- The contract has no escalation trigger for a pipe-to-shell. The raise to tier 3 is enforced here with the same ceiling as `dev.shell.run` (`policy.allowed_tier`). Voice approval stays in the harness.
- Integrator: add this importer to `pnpm-lock.yaml`. Do not treat `zod` as a new package; `4.6.7` is already locked.

```yaml
packages/tools/dev-infra/env:
  dependencies:
    '@omnis/capability-spec':
      specifier: workspace:*
      version: link:../../../capability-spec
    '@omnis/shared':
      specifier: workspace:*
      version: link:../../../shared
    zod:
      specifier: ^4.6.7
      version: 4.6.7
```
