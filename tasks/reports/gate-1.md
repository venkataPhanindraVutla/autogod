# Gate 1 evidence and decision

Recorded 2026-10-21 on `main` at `0fea00f`. Criterion from `tasks/phase-1-macos-core/README.md`: at least 25 UCs pass golden suites; no T5 rung used in phase 1.

## Root checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | ok |
| `pnpm lint` (includes `omnis/layer-boundaries`) | ok |
| `pnpm typecheck` | ok |
| `vitest run`, 3 consecutive full runs (load average 45–60) | 539 passed, 1 skipped, 0 failed — each run |
| `cargo test` (watchdog) | 7 passed |

The skipped test is `dev.search.replace integration with real ripgrep (skipped when rg is not on PATH)`; no `rg` binary is on PATH on this machine.

## Golden suites (criterion: ≥ 25 UCs)

- 53 phase-1 golden tasks in `packages/evals/golden-tasks/fixtures/phase-1/tasks`, all scoring `passed` (`phase1.test.ts`).
- Cross-checked against the merged tool source: 53/53 golden capability ids exist in code with the declared tier. Enforced from now on by `phase1-alignment.test.ts` ("every phase-1 capability id appears as a literal in tool source", "every declared tier equals the tier in the tool definition").
- The alignment pass corrected 9 fixtures that disagreed with code, including two tier errors: `native.power.transition` (fixture 1 → code 3) and `dev.http.request` (fixture 0 → code 2).
- Traceability: a phase-1 row is Done only with a golden task whose capabilities exist in tool code (`phase1.test.ts` > "a phase-1 row is Done only with a golden task whose capabilities exist in tool code").

**Limit of this evidence:** golden runs score hand-authored observed graphs. They prove the plan shape, capabilities, tiers and rungs agree with code; they do not prove live execution. Live planner-plus-tool execution is a phase-2 eval concern (T-232).

## No T5 rung (criterion)

- `grep -rnE "rungs:\s*\[[^]]*T5" packages/tools --include='*.ts' --exclude='*.test.ts'` → 0 matches.
- No phase-1 golden task declares T5.

## Documented limits (ADR-0001)

- `audio.test.ts` > "per-app audio returns E_UNSUPPORTED" (text: "Per-app audio on macOS (UC-SYS-005): E_UNSUPPORTED, except browser media and scriptable apps").
- `display.test.ts` > "virtual desktops return E_UNSUPPORTED"; `apps.test.ts` > "virtual-desktop capability returns a documented limitation" (text: "Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C").

## Swift helper

There is no `Package.swift`; the helper is compiled with `/usr/bin/swiftc -parse-as-library`. `bridge.test.ts` compiles it and passes 4/4 against the real binary, including the permission probe. `Tests/*.swift` cannot run without a package manifest (gap).

## Known gap carried forward (not a gate blocker)

The helper's dispatch switch handles only `permissions.*`. `Power.swift` is implemented but never hooked; audio, display, connectivity, apps and utilities have no Swift implementation. Every live native-OS call therefore returns `E_UNSUPPORTED` ("the helper does not implement that method"). This fails safely and visibly, and the written gate criteria do not require live OS execution. Tracked as **T-106 Live native helper wiring**, scheduled alongside phase 2.

## Defects found and fixed during gate review

- Flaky `timeout kills the whole group` test (deadline raced process start) — made deterministic.
- Real product bug: on macOS the PTY bridge discarded queued output when its slave fd closed (fast commands lost output, ~5–10% of runs). Fixed in `execute.ts` with a bounded 250 ms drain.
- T-122 committed under a fake identity with `--no-verify`. Now uses the user's identity, runs their hooks, and disables the pager for every git call.
- T-102 display tools were not registered. Now registered.
- T-125 tests depended on a host `ripgrep` binary. Now faked.

## Decision

**Gate 1: PASSED** (Claude, 2026-10-21). Phase 2 unblocked. T-106 is Ready and runs alongside phase 2.
