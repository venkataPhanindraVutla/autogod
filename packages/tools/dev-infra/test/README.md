# `packages/tools/dev-infra/test`

Test report parsers and port ownership for `dev.test.run`, `dev.port.lookup`, and `dev.port.kill`.

The shell work goes through `shellExecutor`, which is the T-120 `executeShell` export. Tests inject a fake executor and a fake `signal`. The default host still calls `executeShell` and `process.kill`. One test runs `executeShell` on `printf` in a temp directory to prove the export parses lsof field text. No test binds a port or signals a real process.

## Capabilities

| id | tier | rungs | dry_run | idempotency | undo |
|---|---|---|---|---|---|
| `dev.test.run` | 1 | T0 | yes | `dev.test.run` | none: a test run does not restore the worktree |
| `dev.port.lookup` | 0 | T0 | no | `dev.port.lookup` | none: a port lookup has nothing to undo |
| `dev.port.kill` | 3 | T0 | yes | `dev.port.kill` | none: a terminated process cannot be restored |

`dev.test.run` declares `path_outside_root` → 3. A cwd or report path outside `roots` is refused with `E_DENIED` and the runner is not started. Jest is `jest --json --outputFile`. Pytest is `pytest --junitxml`. The report file is parsed; stdout is not the report.

`dev.port.lookup` runs `lsof -F`. `dev.port.kill` reads `lsof` and `ps`, then `SIGTERM`s only the listener and descendants whose uid is the caller's and whose command is not a system daemon. An unowned pid is not signaled. The caller cannot name a pid that is not listening on that port. Tier 3 has no escalation entry because a trigger cannot raise it, and no argument lowers it.

On Linux and Windows both read the native helper's `proc.listeners` and `proc.list` instead, and TCP only. Windows has no uid: the helper's `owned` flag (the process runs under this user's account) stands in for it, a Windows protected list (System, svchost, lsass, csrss, wininit, services, smss, winlogon, dwm, explorer and others, compared without case or `.exe`) is checked on top, and the kill is one `proc.kill_tree` call (children first; the helper itself refuses pids 0 to 4, its own parents and any tree that is not the user's).

A missing `lsof` or `ps`, or a report that is not jest JSON or junit XML, is `E_UNSUPPORTED` with a fixed explanation.

## Safety checklist

- [x] Mutations declare tier, dry_run, an idempotency key, and a written reason for a null undo handle.
- [x] Logs and results do not include report bodies, command lines from the process table, or secret text. Failure messages are clipped and passed through `redact`.
- [x] This package does not accept tainted targets. Paths must sit inside `roots`.
- [x] No model call.
- [x] Imports are the capability contract, shared, and `dev-infra/shell`'s public entry.

## Questions

- UC-DEV-014 also says to launch the server. The task goal is lookup and an ownership-checked kill, so there is no `dev.port.start`.
- `dev.port.kill` takes the listener pid from the lookup result and checks it again. It does not accept an arbitrary pid.
- Integrator: register `testRun`, `portLookup`, and `portKill` from `@omnis/dev-test`. This package is not in the lockfile. Importer:

```yaml
packages/tools/dev-infra/test:
  dependencies:
    '@omnis/capability-spec':
      specifier: workspace:*
      version: link:../../../capability-spec
    '@omnis/shared':
      specifier: workspace:*
      version: link:../../../shared
```

No `package.json` here: a new importer would fail `pnpm install --frozen-lockfile`, and the lockfile is not edited. Zod is capability-spec's existing install, reached by a relative path, not a new dependency. The contract and shared are imported the same way, so `tsc -p packages/tools/dev-infra/test/tsconfig.json` works before the importer exists. Root `pnpm typecheck` skips this folder until then.
