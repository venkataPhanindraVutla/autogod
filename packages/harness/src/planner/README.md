# `packages/harness/src/planner`

**Responsibility:** Router and planner: structured task-graph generation.

`classifyIntent` calls ModelGateway alias `fast`. A single-step route sets `bypassPlanner`. An ambiguous route returns one question. An unsafe route sets `flagged` and does not bypass; the tier-3 graph is left for the policy pass.

`planGraph` calls alias `reason` and validates the result with the executor graph schema. It does not classify and it does not set a tier.

**Owning tasks:** T-008

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.
