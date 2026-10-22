# `packages/tools/comms/meetings`

**Responsibility:** Meeting URL handlers, join flow, in-call controls.

**Owning tasks:** T-213

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Capabilities

| Id | Tier | Rungs | Notes |
|---|---|---|---|
| `comms.meeting.join` | 2 | T0, T4 | https Zoom / Teams / Meet links only; any other host is `E_DENIED`. Mic and camera are turned off before joining. Durable idempotency. |
| `comms.meeting.toggle` | 1 | T4 | `device` mic or camera, `state` on or off. App hotkey first, AX press second, state read back after each. Undo handle. |
| `comms.meeting.share` | 2 | T4, T5 | Takes the input lock, picks screen or one window, verifies the sharing indicator. Refuses credential-looking window titles. Durable idempotency. |
| `comms.meeting.leave` | 1 | T4 | Presses leave (and the confirm step where the app has one), verifies the call controls are gone. |
| `comms.meeting.stop_share` | 1 | T4 | Stops the share, verifies the indicator is gone. The undo handle of share. |
| `comms.meeting.state` | 0 | T4 | `in_call`, `mic`, `camera`, `sharing` from the app's real controls. |

Errors: `E_DENIED` (bad host, lock held, credential window, ambiguous window), `E_PARTIAL` (state cannot be read), `E_TIMEOUT` (read back but did not change), `E_UNSUPPORTED` (not in a call, Meet tab not owned, port not wired).

## Untrusted links and tier

`join` is tier 2, so the T-016 taint gate blocks a tainted link until the user confirms; no trigger is needed. `toggle` declares `media_capture_on` (ADR-0007): turning a mic or camera on is tier 2, off stays tier 1. `share` is already tier 2; the contract forbids a trigger that does not raise the tier, so it declares none.

## Ports and how a planner composes them

A tool server may not import another tool server, so this package defines the ports in `src/ports.ts` and never imports `gui-automation` or `native-os`. `createMeetings(deps)` takes:

| Port | Real source |
|---|---|
| `ax.snapshot/press/setValue` | `gui.ax.find` (all controls of the app), `gui.ax.press`, `gui.ax.set_value` |
| `hotkeys.send` | `gui.input.key`, aimed at the app |
| `opener.open` | `native.apps.open_url` (or the equivalent in native-os) |
| `inputLock.acquire` | gui-automation `createInputLock().acquire()`, same shape |
| `browser.ownsMeetTab` | the agent browser (T-201) session registry |
| `store` | `createSqliteIdempotencyStore(<runtime dir>/meetings.sqlite)` |

The harness composes these over MCP calls to the other servers (it may talk to tools, tools may not talk to each other). `src/server.ts` is a standalone stdio entry whose GUI ports all answer `E_UNSUPPORTED`; join dry runs and link rejection work, nothing touches the OS.

Live input is opt-in: the GUI server only posts input when `OMNIS_GUI_LIVE=1`.

## Safety notes

- Meeting links carry passcodes: logs, results and dry runs show provider and host only.
- Mutating steps run under the input lock and re-check the lease before each synthetic event.
- Join and share write a `pending` row to SQLite before acting. On resume with the same key the app state is read instead of acting again.
- Meet is only driven in a tab the agent browser owns.

## Acceptance map

| Criterion | Test (`src/meetings.test.ts`) |
|---|---|
| Link parsing, three providers, other hosts rejected | `link parsing` (all cases), `join returns E_DENIED for another host` |
| Each control reads back; unreadable is E_PARTIAL | `toggle` (hotkey, E_PARTIAL x2, E_TIMEOUT), `state`, `leave`, `share` |
| Share takes the lock and verifies the indicator | `share > takes the input lock...`, `stops and releases the lock...`, `returns E_TIMEOUT ... E_PARTIAL` |
| Untrusted link needs confirmation | `untrusted link confirmation` (declared tier 2; the gate itself is T-016, tested in the harness) |
| Crash between open and checkpoint opens once | `join > opens exactly once when the daemon crashes...` |
| Credential window refused | `share > refuses a window whose title matches a credential pattern` |

## Manual live checks

Run with `OMNIS_GUI_LIVE=1`, Accessibility granted, a test meeting you host yourself.

- **Zoom:** join a test link; confirm mic and camera are off in the pre-join; toggle mic with `comms.meeting.toggle` and see the button flip; share a Notes window and see the green "You are screen sharing" banner; try sharing a window titled "passwords" and confirm refusal; leave.
- **Teams:** same sequence with a `teams.microsoft.com/l/meetup-join/...` link (new Teams, `com.microsoft.teams2`). Check the button titles in Accessibility Inspector match `src/apps.ts`; adjust labels if the localized build differs.
- **Meet:** open the meeting in an agent-browser-owned tab, then toggle and leave. In any other tab or browser, expect `E_UNSUPPORTED`.
- Move the mouse during a share and confirm the run stops with `E_DENIED`.
- AX titles are localized; only English labels are shipped.

## Openers and app tables per OS

`openerFor()` picks the opener: macOS `open`, Linux `xdg-open`, Windows the native helper's `apps.open_url` (`OMNIS_NATIVE_HELPER`; without it the opener says so, E_UNSUPPORTED). All three accept only zoommtg, msteams and https and never put the link in an error. `appsFor(os)` gives the Windows app image names (`Zoom.exe`, `ms-teams.exe`) and Alt/Ctrl hotkeys; the GUI ports stay unwired on Windows.
