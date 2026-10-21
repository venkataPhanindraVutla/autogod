# T-127 PTY bridge without Python

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up (product defect found at gate 2) |
| Depends on | T-120, T-107 |
| Target path | `packages/tools/dev-infra/shell/src/execute.ts`, `packages/tools/native-os/helpers/macos-swift/Sources/Pty.swift` |
| Size | M |

## Why
The shell executor allocates a PTY by running `/usr/bin/python3 -c <bridge>`. On a Mac without the Command Line Tools, `/usr/bin/python3` is an installer stub, so every shell, git, docker and cloud capability fails on a fresh machine. It also fails whenever the parent process architecture differs from Python's (x86_64 Node and the arm64-only CLT Python).

## Goal
The PTY bridge comes from the signed Omnis helper we ship, not from a system Python.

## Requirements
1. Add a PTY mode to the Swift helper (`omnis-helper --pty -- <shell> -c <command>`, or a `pty.spawn` method; choose and document). `openpty`/`forkpty`, `setsid`, `TIOCSCTTY`, `waitpid` come from libc via `Runtime.swift` (no Foundation needed). Keep the existing protocol the executor relies on (separate stdout/stderr, exit code, process-group kill, streaming, drain after exit).
2. `execute.ts` uses the helper binary (path from `OMNIS_MACOS_HELPER`) and keeps Python only as a fallback when the helper is unset, with an explanation if neither exists.
3. The helper must not inherit an architecture preference from its parent: build it arm64 (and x86_64 if universal is cheap) and launch it with its native architecture.
4. All existing shell tests pass unchanged against the helper path; add one test that runs with `/usr/bin/python3` hidden from PATH.

## Acceptance
- [ ] Shell, git, docker, cloud, codex, dev-test suites pass with the helper PTY on this machine (x86_64 Node).
- [ ] With the helper unset and no Python, shell returns E_UNSUPPORTED with an install explanation (test).
- [ ] Process-group kill, timeout and streaming tests unchanged and passing.
- [ ] Lint, typecheck, full suite pass.
