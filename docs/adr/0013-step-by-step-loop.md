# ADR-0013 — The step-by-step loop: plan the next steps from results

**Status:** Accepted · **Date:** 2026-10-23 · **Amends:** ARCHITECTURE §4.1 (flow of a request), T-031 (the answer step) · **Depends on:** ADR-0012

## Context
- **The problem.** Omnis plans the whole task graph before any tool runs. A step cannot use what an earlier step returned. So "delete the largest file in Downloads" or "quit whatever is using the most CPU" either fails or makes the model invent an argument.
- **The alternative.** The reference design runs a step-by-step loop: the model sees each result and picks the next action.
- **What it costs.** A loop gives untrusted content a way to steer later steps. ADR-0012 closes that: an outbound step in a task that has read untrusted content is held.

## Decision
1. **One follow-up call per run.**
   - After a run succeeds with at least one read, the runtime makes one `reason` call (`planNext`). That call either answers the user or returns the next steps whose arguments the results now supply.
   - It replaces the T-031 reply call, so a finished task costs no extra call.
   - The call is `record_content: false`, with the same timeout and caps as the reply.
2. **Results are shown as T-031 shows them.**
   - Plain device state goes as values: file listings, battery, processes, shell output.
   - Private or untrusted content goes as field names and counts only (`shape_only`). This covers mail, documents, pages, clipboard and screen text.
   - The model is told never to take an argument from a `shape_only` result.
   - Each finished step's own arguments go too, capped at 1,000 characters.
3. **New steps are ordinary steps.**
   - They join the task's graph under `more<round>.<id>` and run after everything already run.
   - The whole graph goes through the same pipeline as a first plan:
     - planner checks (catalog-bound capabilities, no tier, no reserved argument);
     - the policy pass, the probe and the plan announcement;
     - the executor, with its confirmation and taint holds.
   - The executor skips checkpointed nodes, so nothing already run runs again.
4. **The first plan stops early.**
   - The planner rule now says: plan only the steps whose arguments you know now, never use a placeholder, and you will see the results.
5. **Bounds and fallbacks.**
   - At most `maxRounds` follow-up rounds (default 4). After that, the plain reply.
   - A recipe replay never continues.
   - A planner failure falls back to the plain reply, and the task still succeeds.
6. **Memory only.**
   - Results are kept in memory for the life of the task, across confirmations and rounds, and dropped when it ends.
   - After a daemon restart the follow-up sees only the steps run since the restart.
7. **No recipes from continued tasks.** A task with follow-up rounds cannot be saved as a recipe: its later arguments came from one run's results.

## Consequences
- **Now possible:** tasks with a lookup step, such as "find X, then act on it". Each added step shows up as a re-announced plan, and each is confirmed by its own tier.
- **Still not possible:** acting on what a private or untrusted read said, such as replying to the sender of an email, because the model sees only the shape of that content. Lifting this means sending private content to the model; that needs an explicit user setting and a new ADR.
- **Costs:** a task that reads costs one `reason` call where it used to cost one `fast` call. A task that adds steps costs one more call per round.

## Amendment 1 — steering notes (same date)
- **What the user does.** `task.steer {task_id, text}` adds a note to a task that is planning, running, waiting for a confirmation or waiting on the user. In the shell this is the "Add to running task" toggle in the command bar.
- **Where it is stored.** The note is saved with the task as a clarification under "added while the task ran", so it survives a restart, and it becomes part of the request the next round plans with.
- **When it applies.** A pending note gets a follow-up round even when nothing was read.
- **Limits:**
  - At most 5 notes per task.
  - A task waiting on a question takes `task.answer`, not a note.
  - A note cannot change a step that is already waiting for confirmation. Rejecting that step ends the task, so the user asks again.

## Amendment 2 — long results (same date)
- **What changed:**
  - A result over the per-step cap keeps its start (60%) and its end (40%), with ` …[N characters omitted]… ` between them, and the step carries `omitted_chars`. A failing command prints its error last.
  - The total budget is given to the newest steps first, so a later round is not starved by earlier ones.
  - The catalog is at version 2, with the matching rule: never guess the missing part.
- **Rejected:** saving full results to files for the model to page through. Results never touch disk (T-031), and no tool reads a stored result back in sections. Revisit together with an opt-in for private content.

