# `packages/harness/src/recipes`

**Responsibility:** Recorded, parameterized, versioned graphs with drift detection.

**Owning tasks:** T-303

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## API (T-303)

```ts
const recipes = createRecipes({ dir, gateway, listCapabilities, appVersions?, vectors?, threshold?, log? })
recipes.beforePlan({ intent, signal? }): Promise<RecipeReplay | null>
recipes.record({ name, request, graph, run, taint?, appVersions? }): Promise<Recipe>   // opt-in "save as recipe"
recipes.wrapReplan(replay, replan): ReplanHook
recipes.markStale(recipeId, reason): void
recipes.history(name): Recipe[]
```

### Runtime wiring (T-020)

1. `beforePlan({ intent })` first. `null` means plan as usual. A `RecipeReplay` carries `graph` (a normal `TaskGraph`), `recipe` and `params`. It never throws for a missing, drifted or unmatchable recipe; model errors are logged and return `null`.
2. Run `replay.graph` through `runGraph` exactly like a planned graph (policy, taint gate, confirmations, approvals). Pass `replan: recipes.wrapReplan(replay, plannerReplan)`: a `postcondition` or `precondition` failure marks the recipe stale with the reason, then the planner re-plans. If a replay fails without reaching the hook, call `markStale`.
3. "Save as recipe": after a run with `status: 'succeeded'` and `replanCount: 0`, call `record({ name, request, graph, run: { status, replanCount, outcomes }, taint: store.loadTaint(taskId) })`. Refused (`RecipeError`) unless every node succeeded, every tier >= 1 node has a postcondition, no literal matches untrusted content outside the request, and no secret is present.
4. `listCapabilities` must return the live contracts the launcher offers (`{ capability, inputSchema? }`). The launcher does not expose these yet; the integrator supplies them from the same list it indexes.

### Rules

- Literals found verbatim in the request become typed params (`string`, `number`); other literals stay constants. `{{cred:..}}` references stay as is. Tainted literals not in the request, and secrets, refuse recording.
- Match: embedding search over request examples (`embed` alias), then a `fast` structured call for params. Every extracted value must have the declared type and appear in the request, or there is no match.
- Replay builds nodes from the **live** capability contract after its hash matched the recorded one, so a recipe cannot lower a tier, drop an escalation or skip a confirmation. `risk_tier` hints are carried over (they only raise).
- Contract hash: sha256 over canonical JSON of id, tier, rungs, dry_run, idempotency key, escalations (sorted), `untrusted_output` and input schema.
- Versions: re-recording a name adds a version; only the latest version of a name is matched, and a stale latest version is not matched until re-recorded. History is kept.

## Run by id (T-023a)

`run(id, params?)` returns a `RecipeReplay` for a trigger target: no request text, no model call. The newest version of the recipe's name is replayed; omitted parameters take the recorded examples. A missing, stale or drifted recipe throws `RecipeError` (a drifted one is marked stale first), so a scheduled run fails visibly instead of planning from guessed text. The runtime stores the recipe id and version on the task record, so a replay that fails after a restart still marks the recipe stale. Tests: `T-023a: run(id) ...` in `recipes.test.ts`, `T-023a: ...` in `runtime.test.ts`.
