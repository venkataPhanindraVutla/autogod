# ADR-0011 — Harness-owned call grant, tier parity, per-call idempotency

**Status:** Accepted · **Date:** 2026-10-22 · **Amends:** ADR-0005, ARCHITECTURE §6, the kit `tools/call` envelope

## Context
T-406 and a follow-up security review found three defects. Each was reproduced with the real executor, the kit server and the real dev-infra tools.

1. **Planner arguments steer tool safety.**
   - Several tools read `policy {allowed_tier, triggers}`, `roots`, `org_domains`, `confirmed`, `resend_confirmed` or `bin` from their arguments. The harness passes planner args to tools unchanged.
   - A planner can therefore:
     - lift a tool's tier-3 ceiling. `dev.shell.run rm -rf <outside root>` ran under the default `notify` mode with no confirmation, and under `ask` it accepted a voice approval;
     - widen the roots;
     - choose the executable. `dev.cloud.read` at harness tier 0 ran `/bin/rm`.
   - Preconditions: planner output only.
2. **The tool and the harness compute different tiers.**
   - The harness checks `path_outside_root` only on fixed `PATH_KEYS`, which omit `cwd`, `profile`, `repo`, `context`, `dockerfile` and `journal_dir`.
   - Value-based raises are not declared at all, for example `manager: apt|dnf|script` or `scope: machine`.
   - So `dev.sys.install` via apt is tier 3 in the tool and tier 2 (voice-approvable) in the harness, and `dev.env.set` with a profile outside the roots is tier 1 in the harness.
3. **A static idempotency key.**
   - The executor sends each capability's metadata `idempotency_key` literally. The kit cache, the shell cache and the comms send journal all key on it, and the journal is on disk.
   - Effects:
     - a second, different call of the same mutating tool is `E_DENIED`;
     - an identical one replays the old result without applying;
     - after the first send, every later message send is blocked permanently;
     - failures are cached too.
   - This affects macOS today.

## Decision
1. **The grant envelope.** `tools/call` carries `grant`, a sibling of `dry_run` and `idempotency_key`. Only the executor writes it, and tools read it from `ToolContext.grant`:

```ts
GrantSchema = z.strictObject({
  tier: TierSchema,                          // the tier the user (or mode) approved for this node
  triggers: z.array(EscalationTriggerSchema),// escalations the approval covered
  method: z.enum(['auto', 'notify', 'click', 'key', 'voice']),
  roots: z.array(z.string()),                // granted roots from the daemon, never from the plan
  org_domains: z.array(z.string()),
  task_id: z.string().min(1),
  node_id: z.string().min(1),
})
```

   - A mutating call (tier ≥1, not a dry run) without a grant is refused by the kit.
   - **Tool rule.** A tool performs an effect only when all of these hold:
     - its computed tier ≤ `grant.tier`;
     - its computed triggers ⊆ `grant.triggers`;
     - a computed tier of 3 has `grant.method ∈ {click, key}`.
   - **Escalation path.** Otherwise the tool returns `E_DENIED` with `required_tier` and `required_triggers` on the error. The executor raises the node to that tier and asks for confirmation again, the same way as the T5 raise. It never auto-approves the raise.
2. **Reserved argument keys.**
   - `RESERVED_ARG_KEYS = ['grant','policy','allowed_tier','confirmed','resend_confirmed','roots','org_domains','bin']`.
   - The planner schema and the executor reject a plan node whose args contain any of them. The plan fails validation and is re-planned; the keys are never silently stripped.
   - Tool input schemas drop these keys.
   - Executables are resolved by the tool server (fixed names through PATH lookup, or server config), never taken from args.
3. **Tier parity.**
   - **Dry-run probe.** Before confirmation, the runtime dry-runs every mutating node. The node's tier is `max(policy tier, tool dry-run tier)`, and its triggers are the union of both. A dry run has no effect, so planner args are safe to pass to it.
   - **Declared selectors.** `TierEscalation` gains an optional `when` selector, so the plan preview and the policy engine compute the same raises statically:
     - `path_keys` lists the argument keys holding paths checked against roots;
     - `equals: {key, values}` raises on argument values, such as `manager ∈ {apt, dnf, script}` or `scope = machine`.
   - **Parity test.** For every manifest capability and an args corpus, the harness tier must be at least the tool's dry-run tier.
4. **Per-call idempotency.**
   - The executor sends `idempotency_key = sha256(task_id, node_id, canonical(args), grant.tier)`. It is stable across retry and resume, and distinct across nodes and tasks.
   - The metadata `idempotency_key` becomes a declaration only: the capability supports idempotent replay.
   - The kit, the shell and the comms journal cache only `ok` results.

## Consequences
- Planner output can no longer weaken any tool-side check. Confirmations always cover the tool's real tier.
- Voice can never approve a tier-3 effect, because the method is carried in the grant and checked at the tool.
- Repeated commands and message sends work.
- Costs: a dry-run round trip per mutating node before confirmation, and a contract change, coordinated through T-024 and T-025.
