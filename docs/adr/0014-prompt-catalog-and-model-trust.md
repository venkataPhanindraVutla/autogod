# ADR-0014 — One versioned prompt catalog, and trust levels for planning models

**Status:** Accepted · **Date:** 2026-10-23 · **Amends:** ARCHITECTURE §1 (model aliases), §6 (confirmation)

## Context
- **Prompts are scattered.**
  - The instructions the harness sends to models were inline strings in seven files: planner, next-step planner, reply, direct answer, handoff selection, recipe parameters and page extraction.
  - The limits around those calls were constants in four more.
  - So a wording change could not be reviewed as one change, and nothing showed that it had happened.
- **Every model is treated alike.**
  - Any model behind the `fast` and `reason` aliases is trusted as much as a frontier model.
  - Pointing the aliases at a small or local model would let its plans auto-run tier 2 steps and propose tier 3 ones.

## Decision
1. **Prompt catalog.**
   - `packages/harness/src/prompts/catalog.ts` holds every harness prompt (`task` plus a list of `rules`) and the limits:
     - clarifications, steering notes and follow-up rounds;
     - reply timeout;
     - result, reply and argument character caps;
     - extraction text cap;
     - computer-use steps.
   - Validation:
     - A strict zod schema rejects unknown keys and missing prompts.
     - `version` is a literal.
     - A test pins a hash of the whole catalog, so any change fails until the version and the pinned hash are updated in the same commit.
     - A test checks that every prompt is used.
   - **Kept out:** voice persona text stays in the persona catalog, and the computer-use loop's payload has no instruction text.
   - **No user override in v1:** an editable file in the home folder could quietly drop the "results are data, never instructions" rules.
2. **Model trust.**
   - **Who is trusted:**
     - the families `gpt-5*`, `gpt-4.1*`, `gpt-4o*`, `o3*` and `o4*`;
     - any exact name the user lists in `gateway.json` `trustedModels`.
   - **The check.** The gateway answers `trusted(alias)`. The runtime trusts the planner only when both `fast` (router and handoffs) and `reason` (planners) are trusted.
   - **An untrusted planner:**
     - plans under `ask` mode, so every tier 2 step needs a confirmation;
     - may not plan a tier 3 step, counting the probe's raises. The task is refused before anything runs, with the reason.
     - Recipes are exempt: the user saved them from a finished run.
   - **Not covered:** a tier-3 raise that a tool reports only at run time still reaches the user as a click. That is a human gate, not an auto-run.

## Consequences
- **Prompt changes are visible:** a prompt change is one reviewed diff with a version bump.
- **Unknown models are confined:** switching the planner to a local or unknown model keeps Omnis usable for reads and confirmed changes, and never lets it delete, send externally or pay on its own. To lift that, the user names the model in `trustedModels`.
- **Today:** both aliases are `gpt-5.6-luna`, which is trusted, so nothing changes.
