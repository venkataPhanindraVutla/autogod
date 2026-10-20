# Task workflow

These briefs are the work queue for Cursor. Claude reviews each PR against the five gates below.

## How to take a task

1. Open `STATUS.md`. Pick the first row marked **Ready**, in phase order.
2. Read the brief, then `AGENTS.md`, `ARCHITECTURE.md` (§ listed in the brief) and `.cursor/rules/`.
3. Restate the acceptance criteria and list files you will touch. Stop and ask if anything is ambiguous.
4. Branch `task/T-XXX-slug`. Build, test, and tick the boxes in the brief as they pass.
5. Open a PR using the template below. Move your row to **In review** in the same PR.

## PR description template

```
## T-XXX — <title>

Acceptance
- [x] criterion — test name / manual check
- ...

Safety checklist
- [x] answered per brief

Commands run
<exact command> → <result summary>

Questions for reviewer
- none / list
```

## Review gates (Claude)

1. **Boundaries** — layer rules respected; lint green.
2. **Contract** — capability schema complete: tier, rungs, dry_run, idempotency, undo, escalation.
3. **Tests** — every acceptance box has a test or a documented manual check; failure paths covered.
4. **Safety** — checklist answered honestly; no tainted input reaching tier ≥2; no secrets in logs.
5. **Scope** — nothing outside the brief; no silent fallbacks.

Outcome: **Approved** (merge, row → Done) · **Changes requested** (row stays In review) · **Blocked** (question must be answered first).

## Phase gates

A phase is complete only when its gate in the phase README passes, with demo output and eval results attached. Tasks in the next phase stay Blocked until then.

## Status values

| Status | Meaning |
|---|---|
| Ready | All dependencies are Done |
| Blocked | A dependency is not Done |
| In progress | Cursor is working on it |
| In review | PR open |
| Done | Merged, reviewed, row updated |

## Files

- `TEMPLATE.md` — brief template used to create new tasks
- `STATUS.md` — board
- `phase-*/README.md` — phase goal and gate
