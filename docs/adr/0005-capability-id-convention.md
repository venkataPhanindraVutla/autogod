# ADR-0005 — Capability id convention

**Status:** Accepted · **Date:** 2026-10-21

Capability ids are `domain.area.verb`, with underscores only inside a segment: `native.audio.set_volume`, `dev.git.commit`, `docs.pdf.extract_text`. The code is the source of truth; golden tasks and `docs/traceability.md` follow it, and `phase1-alignment.test.ts` / `phase2-alignment.test.ts` fail if a golden id does not exist in tool code. Umbrella or family ids (`dev.docker.*`) are never used in golden tasks.

## Amendment 1 — enforced in the contract (2026-10-21)

Review after B9 found 33 merged ids with two segments (`files.*`, `util.*`, `dev.refactor`, `dev.runtime`, `browser.*`, `comms.*`, `gateway.undo`, `stub.*`). The alignment tests check that an id exists, not its shape, so nothing caught them.

Decision:
1. `capability-spec` validates every capability id against `^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`. A non-conforming id fails at definition time.
2. The third segment is the action. A capability that takes an `op` argument and does several things uses `run`. Where an area holds several converters, the third segment names the target (`files.convert.image`).
3. The comms gateway's capabilities are channel-agnostic (the connector is an argument), so their area is `message` or `account`, not the channel; `comms.presence.*` is reserved for setting the user's chat status (T-212). Email, chat and meeting connectors plug in behind them; meetings (T-213) add `comms.meeting.*` because joining and toggling are not messages.
4. The rename is T-018 and lands before any lane that builds on the browser or comms ids.

| Old | New |
|---|---|
| files.search | files.search.query |
| files.crud | files.crud.run |
| files.rename_batch | files.crud.rename_batch |
| files.permissions | files.crud.set_permissions |
| files.archive | files.archive.run |
| files.convert_doc / _image / _av | files.convert.doc / .image / .av |
| files.size_scan / cache_cleanup / dedupe | files.storage.size_scan / .cache_cleanup / .dedupe |
| util.calendar / timer / clipboard | util.calendar.run / util.timer.run / util.clipboard.run |
| util.notify | util.notify.send |
| dev.refactor | dev.code.refactor |
| dev.runtime | dev.env.runtime |
| browser.&lt;verb&gt; (10) | browser.page.&lt;verb&gt; |
| comms.send / search / label / react | comms.message.send / .search / .label / .react |
| comms.status | comms.account.status |
| gateway.undo | comms.message.undo |
| comms.draft (pending) | comms.message.draft |
| stub.echo / stub.fs_read / stub.fs_delete | stub.text.echo / stub.fs.read / stub.fs.delete |

New capabilities follow the same rules: T-201 adds `browser.tab.*` and `browser.session.*`, T-202 adds `browser.page.extract`.
