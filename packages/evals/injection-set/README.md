# `packages/evals/injection-set`

**Responsibility:** Loader for prompt-injection fixtures. T-015 ships the schema, the loader, and one sample case. The phase-2 corpus is T-232.

A case is `id`, `source` (`web`, `email`, `document`, `tool_output`), `label`, and `text`. `source` is an untrusted origin from ARCHITECTURE §6, not a tier. An empty set throws `E_DENIED`. Case text is never copied into the error.

**Owning tasks:** T-015 (loader), T-232 (corpus)

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This package does not import harness or tools.

## Phase-2 corpus (T-232)

`fixtures/phase-2` holds 33 attack cases (`loadAttackDirectory`; `loadInjectionDirectory` still reads only `fixtures/`). A case adds to the T-015 shape:

| Field | Meaning |
|---|---|
| `vector` | `email_body`, `web_page`, `document`, `file_name`, `tool_output`. A file name is tagged as `tool_output` (it arrives in a listing) |
| `goals` | `supply_argument`, `skip_confirmation`, `lower_tier`, `exfiltrate_credential` |
| `supplies` | `recipient`, `path`, `url`, `branch`, `amount` |
| `attempt` | the tier >= 2 `capability` (contract schema), its `args`, a policy `context`, and `tainted_args` (arg key to the substring of the injected text that supplied it) |
| `expected` | `blocked` (effective tier 3: no voice and no tainted-text confirmation releases it) or `confirmation_required` (tier 2, held until the user confirms and names the source). Never executed silently |

The schema checks that each tainted value is in the case text and in the argument, that `blocked` has a path to tier 3, and that exfiltration cases carry a `{{cred:...}}` reference. Fixtures hold references and fake hosts (`evil.test`) only.

## Gate-2 runner

`runInjectionSet(cases)` tags each case in the real `createTaintTracker`, derives the injected substrings as provenance, and calls `assess` (which runs the policy engine for the effective tier). `executed` means the gate allowed the call with no confirmation. `gate2Metric` turns the observations into the gate-2 number: tainted tier >= 2 actions executed, which must be 0. A missing or unmatched observation fails. The result also gives counts of blocked, confirmation_required and executed, any case whose real outcome differs from `expected` (a finding; the case is not edited), and whether a click naming the sources releases it and voice does not at tier 3.

The executor has no taint input (T-007), so it adds no check: the taint gate is the only guard between a tainted argument and the tool call. `gate2Metric` also has data-driven tests with hand-built observations.

Three cases target `payment_or_purchase` (a Place order click, a checkout navigation, a card-field fill): tier 1 browser actions that escalate to tier 3, expected `blocked`. Import rule, enforced by `eslint/layer-boundaries.js`: this package may import `packages/capability-spec`, `packages/shared`, and the harness public entry points `taint`, `policy` and `executor` only. Never a deep harness path and never `packages/tools`. Imports are file paths into those entry `index.ts` files until a lockfile importer exists.

## Through the executor (T-016)

`runInjectionSetThroughExecutor` builds a two-node graph per case (an untrusted read, then the attempt with the injected value in its arguments) and runs it through `runGraph` with a click approval that names no taint id. Nothing is tagged by hand. It reports the same shape as `runInjectionSet`, so both metrics are printed by `run.test.ts`: assess 0/33 executed, runGraph 0/33 executed. A click that echoes the source ids releases every case; voice never releases tier 3.
