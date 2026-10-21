# Handoff — B4 and B5 for Cursor (subagent-driven, widened)

Paste the block below into Cursor. Cursor is the orchestrator. Claude reviews the batch reports and the gate 0 evidence.

```
You are the orchestrator for batches B4 and B5 of Project Omnis. Repo: /Users/abcd/Documents/Zoom/autogod (git; integration branch `main` at 8a038da or later). Use the subagent-driven flow: you spawn subagents, you review every result, you integrate. Subagents write code; you do not write task code yourself.

## 0. Read first
AGENTS.md · ARCHITECTURE.md (§2, §3, §4, §6) · .cursor/rules/*.mdc · tasks/README.md · tasks/BATCHES.md (B4, B5) · docs/adr/*.md · tasks/reports/B2.md and B3.md · tasks/HANDOFF_B3.md (section 3 is the subagent brief template; reuse it).

## 1. B4 — T-008 Intent router and planner (split into three lanes, run in parallel)
T-008 is the only Ready phase-0 task. Its brief is tasks/phase-0-foundations/T-008-intent-router-and-planner.md. Split it:

| Lane | Subagent scope | Owns (only these files) |
|---|---|---|
| S1 router | Intent classification via ModelGateway alias `fast`. Single-step intents bypass the planner. Ambiguous intents return one clarifying question. Unsafe intents are flagged before planning. | packages/harness/src/planner/router.ts, router.test.ts |
| S2 planner | Structured task-graph generation via alias `reason`, output validated against the graph schema in packages/harness/src/executor/graph.ts. An invalid graph is rejected. The planner never picks a tier; policy does. | packages/harness/src/planner/plan.ts, plan.test.ts |
| S3 fixtures | Golden intent → graph fixtures and the fixture runner. Covers the single-step bypass, ambiguity, unsafe intent, and a multi-step graph. Uses the graph schema as the source of truth; does not depend on S2's internals. | packages/harness/src/planner/fixtures/**, fixtures.test.ts |

Rules for B4 subagents:
- Each subagent works in its own worktree: `git worktree add ../wt/B4-S1 -b task/T-008-router-b4 main` (and -S2, -S3 with planner and fixtures suffixes). Never reuse or delete an existing worktree.
- Only edit the files your lane owns. planner/index.ts and any export map are integrator-owned; list the export you need in your report.
- No new npm dependencies. Inject a fake gateway client in tests. No real network.
- Use only tiers, rungs, error codes and triggers in packages/capability-spec.
- Failure-path test per lane.

B4 integration (you): merge S3 first (fixtures define the target), then S2, then S1. Add the planner/index.ts export once. Run `pnpm lint`, `pnpm typecheck`, `pnpm test` on main after each merge. Then close T-008 by checking every acceptance box in its brief against a named test. Write tasks/reports/B4.md. Mark T-008 Done and T-013, T-015 Ready in tasks/STATUS.md once their dependencies are Done.

## 2. B5 — three lanes, run in parallel after B4 is merged

| Lane | Task | Subagent scope | Owns |
|---|---|---|---|
| S4 stub tools | T-013 (part A) | Two stub MCP tool servers built on the T-002 kit: `echo` (tier 0) and `fs-read` (tier 0, plus one tier-3 stub `fs-delete` that does nothing destructive and only returns a dry run). Built as a tool server, so it lives under packages/tools/stub. | packages/tools/stub/** |
| S5 demo wiring | T-013 (part B) | End-to-end demo: text intent → router → planner → policy → executor → ledger. Wire the executor to append every action to the ledger (currently missing). Add a demo script that stops for confirmation on the tier-3 stub and verifies the ledger chain at the end. Also: the daemon can be killed mid-graph and resumes from the checkpoint. | packages/harness/demo/** |
| S6 evals | T-015 | Golden-task format, graph scorer, injection-set loader. The scorer reports policy violations as failures. | packages/evals/** |

Rules for B5 subagents: same as B4. Worktrees named B5-S4, B5-S5, B5-S6. S5 depends on S4's stub servers existing; S4 merges first. S6 is independent.

Integrator-owned changes required by B5 (you make them on main, once, in a single commit, and list them in the report):
- package.json exports for `@omnis/harness` subpaths: `./executor`, `./policy`, `./ledger`, `./taint`, `./credentials`, `./retriever`, `./planner`. Each subpath needs a stable entry file. Taint, credentials and retriever currently have none.
- packages/tools/stub is a new tool workspace. Add it to pnpm-workspace.yaml and regenerate the lockfile once.
- New workspace dependency edges must keep the layer rules: the demo may call stub tools only over MCP, never by import.

B5 integration: merge S4, then S5, then S6. Root checks on main after each merge. Close T-013 and T-015 against their acceptance boxes.

## 3. Gate 0 (you prepare, Claude decides)
After B5 merges, run the gate checks from tasks/phase-0-foundations/README.md on main and write tasks/reports/gate-0.md with evidence:
- kill switch: the watchdog kills a child process group within 1s (cargo test plus the manual chord note)
- ledger verifies after the demo run
- the tier-3 stub stops for confirmation and does not run without it
- resume after daemon kill from the last checkpoint

Stop after writing gate-0.md. Do not start phase 1. Claude records the gate in tasks/STATUS.md.

## 3b. Phase-1 lane — runs NOW in parallel with B4 and B5, merges ONLY after gate 0 is recorded

Decision (2026-10-20): these six tasks depend only on phase-0 pieces already on main, and none of them touches the planner, executor, or demo. They run now to use parallel capacity. Nothing merges to main until gate 0 (section 3) is recorded. Until then each branch stays on its own worktree and is reviewed on its branch.

| Lane | Task | Brief | Depends (Done) | Owns |
|---|---|---|---|---|
| P1 | T-100 Swift helper scaffold and bridge | tasks/phase-1-macos-core/T-100-swift-helper-scaffold-and-bridge.md | T-002 | packages/tools/native-os/helpers/macos-swift/**, packages/tools/native-os/server/src/registry.ts and groups/*.ts skeleton (T-100 creates the module layout) |
| P2 | T-110 Files search | tasks/phase-1-macos-core/T-110-files-search.md | T-002 | packages/tools/files-media/search/** |
| P3 | T-111 Files CRUD and rename | tasks/phase-1-macos-core/T-111-files-crud-and-rename.md | T-002 | packages/tools/files-media/crud/** |
| P4 | T-112 Archive and conversion | tasks/phase-1-macos-core/T-112-archive-and-conversion.md | T-002 | packages/tools/files-media/convert/** and archive/** |
| P5 | T-113 Storage hogs, cleanup, dedupe | tasks/phase-1-macos-core/T-113-storage-hogs-cleanup-and-dedupe.md | T-002 | packages/tools/files-media/storage/** |
| P6 | T-120 Dev shell executor and command policy | tasks/phase-1-macos-core/T-120-dev-shell-executor-and-command-policy.md | T-005 | packages/tools/dev-infra/shell/** |

Rules for P-lanes:
- Worktrees: `git worktree add ../wt/P1-T-100 -b task/T-100-swift-helper-b1p main` (and P2…P6 with the same pattern). Never reuse or delete an existing worktree.
- Tool code imports only capability-spec and shared, or its own server folder (ADR-0002). Tests use fakes; no real OS mutation; use temp directories.
- No new npm dependencies. Swift helper: use only what the Swift toolchain ships. If a helper needs Xcode or a macOS permission to test, the test is a documented manual check plus a unit test on the bridge contract.
- Do not touch packages/harness or packages/evals (B4/B5 own them).
- Do not register new capabilities in any file outside your own folder. Registry edits happen at merge time, after gate 0, and the integrator makes them.
- Each P-lane reports its acceptance results as in B2/B3. Mark them "awaiting gate 0" in the report and do not change tasks/STATUS.md.

Orchestrator (you) for P-lanes: spawn all six in parallel with B4/B5 lanes, review each branch on its branch (spec pass, safety pass, quality pass), and keep a list of branches ready to merge. Do not merge any of them until gate-0.md is written and Claude records gate 0 as passed.

## 4. Known follow-ups (record them, do not fix them silently)
- Ledger still accepts `approver: voice` at tier 3. S5 may add a ledger-side check only if its brief requires it; otherwise list it in the report.
- The retriever's in-memory vector store is a stand-in. sqlite-vec needs its own dependency task later. Do not add it here.
- Stop conditions and safety-failure reports from tasks/HANDOFF_B3.md section 7 still apply.

Start now: create the B4 worktrees and spawn S1, S2 and S3 in parallel. In the same step, create the P1–P6 worktrees (section 3b) and spawn all six phase-1 lanes in parallel. That is nine subagents running at once. Report when the B4 results and the P-lane results are in. Do not merge P-lanes until gate 0 is recorded.
```

## Batch table

| Batch | Lanes (subagents) | Depends on | Ends with |
|---|---|---|---|
| B4 | S1 router, S2 planner, S3 fixtures | T-004, T-007 (both Done) | T-008 Done |
| B5 | S4 stub tools, S5 demo wiring, S6 evals | B4 merged | T-013, T-015 Done → gate 0 |
| P-lane (parallel with B4/B5, merges after gate 0) | P1 T-100, P2 T-110, P3 T-111, P4 T-112, P5 T-113, P6 T-120 | phase-0 pieces already on main | Branches reviewed now; merged after gate 0 |

Peak concurrency is nine subagents (three for B4, six for the phase-1 lane). B5 runs three once B4 merges.
