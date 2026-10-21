# Handoff — B2 for Cursor (builder)

Paste the block below into Cursor. Cursor is the builder. Claude reviews each branch against its brief and integrates.

```
You are the builder for batch B2 of Project Omnis. Repo: /Users/abcd/Documents/Zoom/autogod (git, integration branch `main` at 6a7debb or later).

Read first: AGENTS.md, ARCHITECTURE.md (§2, §3, §4, §6), .cursor/rules/*.mdc, tasks/README.md, tasks/BATCHES.md (B2 section), docs/adr/*.md.

Build four tasks in parallel, one agent or thread each:
- T-002 tool-server kit → brief tasks/phase-0-foundations/T-002-tool-server-kit.md → packages/shared
- T-004 ModelGateway → brief tasks/phase-0-foundations/T-004-modelgateway.md → packages/harness/src/gateway
- T-005 policy engine → brief tasks/phase-0-foundations/T-005-policy-engine.md → packages/harness/src/policy
- T-006 audit ledger → brief tasks/phase-0-foundations/T-006-audit-ledger.md → packages/harness/src/ledger

Worktrees: the earlier worktrees ../wt/T-002, ../wt/T-004, ../wt/T-005, ../wt/T-006 were stopped mid-work. Their contents are unreviewed. Do NOT build on them and do NOT delete them.
1. For each, run `git -C ../wt/T-00X status --short` and `git -C ../wt/T-00X log --oneline main..HEAD`. Record the output in tasks/reports/B2-prior-state.md.
2. Create fresh worktrees from main with new branch names: `git worktree add ../wt/B2-T-00X -b task/T-00X-<slug>-b2 main`, where <slug> is the brief's slug. Work only in those.

Rules (every task):
- Acceptance checkboxes in the brief are the definition of done. Each checkbox needs a named test or a documented manual check.
- Do NOT edit: root config (package.json, pnpm-workspace.yaml, pnpm-lock.yaml, tsconfig*.json, turbo.json, vitest.config.ts, eslint.config.js, eslint/*, .github/*), packages/capability-spec/src/index.ts, tasks/STATUS.md. Put any needed change under "Questions" in the report.
- Do NOT add npm dependencies. If a brief needs one, define an interface, use an injected fake in tests, and list the package in the report.
- Use only the contract in packages/capability-spec. Do not invent tiers, rungs, error codes, triggers or fields.
- Never make real network calls or touch the real home directory in tests. Use temp directories.
- Secrets never appear in logs, traces, errors or the ledger.
- Include at least one failure-path test per capability.

Checks before you commit: `pnpm install --frozen-lockfile`, then `pnpm lint`, `pnpm typecheck`, `pnpm test` in the worktree. If pnpm misbehaves, run ./node_modules/.bin/eslint ., ./node_modules/.bin/tsc -p tsconfig.json --noEmit, ./node_modules/.bin/vitest run.

Commit on your branch: "T-00X: <what you built>". Do not merge. Do not push.

Report per task (under 25 lines): branch, commit sha, acceptance n/m with test names, check results, dependency needs, questions.

Stop and report (do not guess) if a brief is ambiguous in a way that changes behaviour, or a required capability is missing from the contract.

Write tasks/reports/B2.md when all four are done: one row per task.
```

Claude reviews each branch after the reports arrive, then merges in dependency order (T-002, T-005, T-004, T-006) and runs the root checks on `main`.
