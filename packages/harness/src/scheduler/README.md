# `packages/harness/src/scheduler`

**Responsibility:** Timers, event bus and proactive triggers.

**Owning tasks:** T-304

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

- Kinds: `timer` (one-shot `at`, or five-field local-time `cron`), `calendar` (N minutes before an event, read through `util.calendar.run`), `fs` (changes under a granted root, debounced), `email` (polls `comms.message.search` no faster than every 60 s).
- Rows live in `<data dir>/triggers.sqlite` and are created disabled. Only `trigger.enable` (method `click` or `key`) arms one. A one-shot timer disables itself after it fires.
- A timer missed while the daemon was down fires once on start, however many intervals passed.
- Fire: `util.notify.send` and a `trigger.fired{announced}` event, then a cancel window (default 10 s; `trigger.cancel_fire`, disable or delete inside it cancels), then `task.submit {source:'event'}`. If the notification cannot be delivered the fire is skipped.
- Event payloads (email subject and sender, changed file paths, calendar titles) go to `task.submit` as `untrusted` context, tagged `email`, `document` or `tool_output` in the taint tracker. They are never in the request text, never in the notification or event, and never stored. Match is by fingerprint, so a payload shorter than 8 characters is not caught as a fragment (a path, address or URL in it still is).
- The first email poll after enabling only records what is in the mailbox.
- Triggers never approve anything: event tasks ask before every tier 2+ node (runtime rule).
- The daemon wires it with `startDaemon({ runtime: { triggers: { dbPath } } })`.
- Meeting join (UC-CMP-001): a target that can join a meeting (`joins_meeting: true`, or request text mentioning join) is accepted only on a calendar trigger with `event_id`; otherwise `E_DENIED`. Enabling it is the armed consent for that one meeting. It fires for that event only, submits `context: { meeting_armed: true }`, and then disables itself. The join node stays tier 2 and waits for confirmation.
