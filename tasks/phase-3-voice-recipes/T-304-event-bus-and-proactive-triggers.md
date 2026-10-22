# T-304 Event bus and proactive triggers

| Field | Value |
|---|---|
| Phase | Phase 3 (wave B) |
| Depends on | T-020, T-303 |
| Target path | `packages/harness/src/scheduler` |
| Size | M |

## Goal
Opt-in triggers (time, calendar, file change, new email) start recipes or tasks, always announcing first.

## Requirements
1. **Trigger kinds:** `timer` (one-shot and cron-like), `calendar` (N minutes before an event, read through `util.calendar.run` tier 0), `fs` (changes under a granted root, debounced), `email` (polls `comms.message.search` at a bounded interval). Each trigger is persisted with an id, kind, config, target (recipe id or request text), and `enabled: false` by default.
2. **Opt-in:** a trigger runs only after the user enables it through IPC (`trigger.create/enable/disable/list/delete`), method click or key only.
3. **Announce first:** before acting, emit a notification (`util.notify.send` plus a `trigger.fired` event) with a cancel window (default 10 s); cancel aborts. Then `task.submit {source: 'event'}`.
4. **Safety:** a triggered task never auto-approves tier ≥2, even in notify mode: every tier ≥2 node waits for an explicit confirmation. Event payloads (email subjects, file names, calendar titles) are tagged untrusted with their source before they reach any argument: `task.submit {source:'event'}` must carry them as tainted context through the T-016 tracker, not as trusted request text (T-020 leaves this to you).
5. Durable across restarts; missed timers fire once on start (not once per missed interval).

## Acceptance
- [ ] No trigger fires without opt-in (test).
- [ ] A notification precedes every triggered action and cancel within the window prevents it (tests).
- [ ] Triggered tier-2 nodes wait for confirmation in notify mode (test).
- [ ] Email-trigger payload is tainted (test).
- [ ] Lint, typecheck, full suite pass.
