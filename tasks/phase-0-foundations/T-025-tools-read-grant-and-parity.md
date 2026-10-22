# T-025 Tools read the grant; reserved keys out of schemas; declared selectors; parity test

| Field | Value |
|---|---|
| Phase | Safety fix (ADR-0011), after T-024 |
| Depends on | T-024 |
| Target path | `packages/tools/dev-infra/{shell,env,docker,cloud,git,test,codex}`, `packages/tools/native-os/server` (power, apps, display), `packages/tools/comms/gateway`, other tools that read reserved keys, `config/tool-servers.json`, `packages/evals` |
| Size | L |

## Goal
Every tool takes its permission, roots and executables from the harness, never from arguments. The harness policy computes the same tier as each tool.

## Requirements
1. **Grant replaces args.**
   - Every tool that read `policy`, `allowed_tier`, `confirmed`, `resend_confirmed`, `roots`, `org_domains` or `bin` from its arguments now reads `ctx.grant` instead. Remove those keys from the tool input schemas; strict schemas then reject them.
   - The tool rule (ADR-0011 §1) is applied in each tool's gate. On a shortfall, return `E_DENIED` with `required_tier` and `required_triggers`.
   - Dry runs report `required_tier` and `required_triggers` for the probe.
2. **Executables.** `bin` is gone. Cloud and docker resolve the provider CLI (`aws`, `gcloud`, `az`, `docker`) by fixed name through `which()` on the platform PATH, or through a server config override that comes from the manifest env, never from the plan.
3. **Declared selectors.**
   - Each capability whose tool raises its tier on argument paths or values declares this in `tier_escalation[].when`:
     - `path_keys` such as `cwd`, `profile`, `repo`, `context`, `dockerfile` and `journal_dir`;
     - `equals` cases such as `manager ∈ {apt, dnf, script}` and `scope = machine`.
   - Fix the missed cases from the review: `git push origin +main` as a force push, and `docker volume prune` without `-f`. A plain `-f` such as in `rm -f` must no longer fire `git_force_push`.
4. **Parity test.** For every manifest capability, over an args corpus that includes each selector case, the harness `evaluateGraph` tier is at least the tool's dry-run tier.
5. **Manifest.** The `dev-infra` entry gains `optionalEnv: ["OMNIS_NATIVE_HELPER"]`, so the PTY helper is the primary path on every OS.
   - Remove the Linux golden test's manifest and idempotency-key patches.
   - Remove planner-supplied `policy` from the golden plans (for example `uc-dev-008`).
6. **Left over from T-024.**
   - **Probe reporting.** Every tool with argument-based raises reports `required_tier` and `required_triggers` on its dry-run result, so the T-024 probe holds the node at the real tier before you are asked. Today such nodes are denied at run time instead. Covers: shell outside the roots, `env.set` outside the roots, apt, dnf, script and winget machine scope.
   - **Remove the bridge.** Delete `legacyArgsFromGrant`, `ToolInvoker.argKeys` and the bridge's call sites once every tool reads `ctx.grant`.
   - **Computer use.** `harness/src/computer-use/loop.ts` uses its own invoker and sends no grant. Route it through `ToolInvoker` with a harness-built grant from the T5 decision, so `gui.*` calls work and are confirmed at the T5-raised tier.
   - **Fixtures.** Remove reserved keys from the golden and injection fixtures (about 107 nodes), and drop the filters T-024 added in `golden-voice-rules.test.ts`, `injection-set/src/run-graph.ts` and `phase4-linux-golden.test.ts`.
   - **Comms resend.** A send left `pending` is released only through a harness re-confirmation. The executor holds the node with an explicit "may already have been sent" read-back at tier ≥2. After a click or key, the grant carries a `resend` trigger. Add `resend` to `ESCALATION_TRIGGERS`; this is an authorised contract edit. Voice may approve it only at tier 2, with that read-back.
   - **Linux gap.** `uc-dev-008` on Linux becomes a real tier-3 confirmation path in the golden run, no longer an `E_DENIED` gap.
7. **Tests.**
   - Per tool: a grant below the computed tier gives `E_DENIED` with `required_tier`, and a tier-3 effect with `method: voice` gives `E_DENIED`.
   - Reserved keys are rejected by the schema.
   - Planner-supplied `bin` is impossible.
   - macOS, `pnpm test:linux` and the Linux golden run are green without the patches.

## Acceptance
- [ ] No tool reads a reserved key from its arguments (grep test).
- [ ] Parity test green across all capabilities.
- [ ] The Linux golden run passes with the real manifest and real keys.
- [ ] Lint, typecheck, full suite green on macOS and Linux.
