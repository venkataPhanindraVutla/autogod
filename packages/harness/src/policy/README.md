# `packages/harness/src/policy`

**Responsibility:** Deterministic tiering, argument escalation, whole-graph pass. No LLM dependency.

**Owning tasks:** T-005

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`evaluateGraph` classifies every node before it returns. Tiers come from `CapabilitySchema`. An escalation applies only when the capability lists the trigger and the arguments match. The effective tier is the max of the base tier and the fired `raise_to` values. Arguments cannot lower it. An invalid node throws `PolicyError`; the pass does not return a shorter confirm list.

| Trigger | Match |
|---|---|
| `glob_delete` | any argument string contains `*` or `?` |
| `git_force_push` | `force: true`, or a `--force` / `-f` token. `--force-with-lease` does not match |
| `path_outside_root` | `path`, `file`, `target`, `source`, or `dest` (and their plural forms) is outside every granted root. An empty root list means every path is outside |
| `prod_cloud_profile` | profile value `prod`, `production`, or `prod-*` / `prod_*`, including `--profile` |
| `external_recipient` | an email whose domain is not in `orgDomains` |
| `docker_prune` | `prune: true`, or `docker system prune` |

Tier 0–1 is `auto`. Tier 2 is `notify` unless `tier2Mode` is `ask`, in which case it confirms and voice may approve. Tier 3 always confirms, `voiceCanApprove` is false, and `targets` lists the argument strings rather than a count. There is no model import in this folder.

## Questions

No capability allowlist was added. "Out of scope" is an invalid node, which throws. `--force-with-lease` is not treated as `git_force_push` because the acceptance names `--force`. Taint blocking is T-010; this pass does not invent a taint field.
