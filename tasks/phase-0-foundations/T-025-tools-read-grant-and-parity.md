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
6. **Tests.**
   - Per tool: a grant below the computed tier gives `E_DENIED` with `required_tier`, and a tier-3 effect with `method: voice` gives `E_DENIED`.
   - Reserved keys are rejected by the schema.
   - Planner-supplied `bin` is impossible.
   - macOS, `pnpm test:linux` and the Linux golden run are green without the patches.

## Acceptance
- [ ] No tool reads a reserved key from its arguments (grep test).
- [ ] Parity test green across all capabilities.
- [ ] The Linux golden run passes with the real manifest and real keys.
- [ ] Lint, typecheck, full suite green on macOS and Linux.
