# `packages/harness/src/planner`

**Responsibility:** Router and planner: structured task-graph generation.

`classifyIntent` calls ModelGateway alias `fast`. A single-step route sets `bypassPlanner`. An ambiguous route returns one question. An unsafe route sets `flagged` and does not bypass; the tier-3 graph is left for the policy pass.

`planGraph` calls alias `reason` and validates the result with the executor graph schema. It does not classify and it does not set a tier. After validation it drops `precondition` and `postcondition` from every tier-0 node (a read has nothing to verify, and capabilities do not declare their output fields); tier 1 and above keep them.

**Owning tasks:** T-008

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.
