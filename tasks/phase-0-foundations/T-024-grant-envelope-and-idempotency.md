# T-024 Grant envelope, reserved keys, tier probe, per-call idempotency (harness and kit)

| Field | Value |
|---|---|
| Phase | Safety fix (ADR-0011), ahead of everything else |
| Depends on | ADR-0011 |
| Target path | `packages/capability-spec/src/contract.ts` (authorised contract edit), `packages/shared/src/kit/*`, `packages/harness/src/{planner,executor,runtime,policy,launcher}` |
| Size | L |
| Followed by | T-025 (tools read the grant, schemas drop reserved keys, selectors declared) |

## Goal
The harness owns every safety input a tool sees. The planner cannot lift a tool's ceiling, widen its roots or replay another call.

## Requirements
1. **Contract** (exactly as ADR-0011):
   - `GrantSchema` and `GRANT_METHODS`;
   - `RESERVED_ARG_KEYS`;
   - optional `required_tier` and `required_triggers` on `ToolErrorSchema`;
   - an optional `when` selector on `TierEscalationSchema` (`path_keys?: string[]`, `equals?: {key: string, values: string[]}`).

   Contract tests are required.
2. **Kit.**
   - `tools/call` accepts `grant`, validated with `GrantSchema`, and passes it to `ToolContext.grant`.
   - A mutating call without a valid grant is refused before the tool runs.
   - The cache stores only `ok` results, and is keyed by the per-call key.
   - The MCP client used by the launcher sends `grant`.
3. **Reserved keys.**
   - The planner schema rejects node args containing any `RESERVED_ARG_KEYS`, at any top-level key. The plan is invalid and the planner is asked again.
   - The executor re-checks before every call (defence in depth) and fails the node with `E_DENIED` if any reserved key is present.
4. **Grant construction.**
   - The executor builds the grant from:
     - the node's final decision: tier, triggers and approval method (`auto` for tier 0, `notify` or `click`/`key`/`voice` per the approval);
     - the daemon's granted roots and org domains;
     - the task and node ids.
   - Voice approvals never produce a tier-3 grant.
4b. **Bridge until T-025 lands.**
   - After rejecting planner-supplied reserved keys, the executor writes the legacy fields itself from the grant for the tools that still read them:
     - `policy: {allowed_tier: grant.tier, triggers: grant.triggers}`;
     - `roots` and `org_domains` from the grant;
     - `confirmed: true` only when `grant.tier === 3` and `grant.method ∈ {click, key}`.
   - It never writes `resend_confirmed` or `bin`.
   - Keep this injection in one function, `legacyArgsFromGrant`, so T-025 can delete it.
   - This closes the exploits immediately without tool changes.
5. **Tier probe.**
   - Before collecting confirmations, the runtime dry-runs each node with tier ≥1, passing a grant of tier 0 and method `auto`.
   - It reads the tool's reported tier and triggers. Tools report these in the dry-run `after`/`before` summary, or as `required_tier` on a dry-run `E_DENIED`. Define one place for them: `result.required_tier` and `result.required_triggers` on a dry-run result. Add them to `ToolResultSchema` as optional fields.
   - It sets the node's tier to max(policy tier, tool tier) and its triggers to the union. A failed probe leaves the policy tier and is noted in the plan preview.
   - Tier-3 nodes keep `voice_can_approve: false`.
6. **Escalation at run time.** If a tool returns `E_DENIED` with `required_tier` above the grant, the executor raises the node and holds it for confirmation at the new tier. This re-uses the T5-raise path. It never auto-approves.
7. **Idempotency.**
   - The key is `sha256(task_id, node_id, canonical(args), grant.tier)`, the same across retry and resume.
   - Remove the use of the metadata key as a call key.
   - The comms send journal and the shell's process cache store only `ok` results.
   - Coordinate the comms and shell changes, since those files are in T-025's areas: make the minimal change here and note it.
8. **Policy selectors.** `policy/match.ts` evaluates `when.path_keys` (roots check) and `when.equals` from capability metadata in addition to today's fixed keys.

## Tests
- **Scripted-planner runtime tests** for each exploit from the review:
  - shell `rm -rf <outside>` with planner `policy`;
  - `dev.cloud.read` with `bin`;
  - `env.set` with a profile outside the roots;
  - `dev.sys.install` with apt, dnf, script, and winget machine scope.

  Each is rejected at plan validation or held at tier 3 with `voice_can_approve: false`, and is never executed under `notify`.
- **Executor and grant:** the executor rejects reserved keys, and the tool receives a grant equal to the decision.
- **Idempotency:** two shell nodes in one task both run; the same command in two tasks runs twice; crash and resume does not apply twice; a timed-out kit call is not cached; two sends with different bodies both send.
- **Probe:** a tool reporting a higher tier raises the node before confirmation.
- **Existing suites** stay green, macOS and `pnpm test:linux`. Update the tests that relied on static keys or planner-supplied policy.

## Acceptance
- [ ] Every exploit from the review is blocked (tests named after each).
- [ ] Idempotency regressions fixed (tests).
- [ ] Lint, typecheck, full suite green on macOS and Linux.
