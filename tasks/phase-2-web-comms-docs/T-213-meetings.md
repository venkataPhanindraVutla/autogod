# T-213 Meetings

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-230, T-106, T-018 |
| PRD use cases | COM-007, COM-008, COM-009 |
| Target path | `packages/tools/comms/meetings` |
| Size | M |

## Goal
Join a meeting from a link or calendar event, and toggle mic, camera and screen share in Zoom, Teams and Google Meet, with every change read back from the app's real state.

## Read first
`tasks/B10-builder-rules.md`, `packages/tools/gui-automation` (`gui.ax.*`, `gui.vision.*`, input lock), `packages/tools/native-os` apps group, `ARCHITECTURE.md` §7.4 and §3.

## Requirements
1. **Capabilities.** `comms.meeting.join` (tier 2), `comms.meeting.toggle` (tier 1; `device: mic | camera`, `state: on | off`), `comms.meeting.share` (tier 2; `target: screen | window`, window by app name), `comms.meeting.leave` (tier 1), `comms.meeting.state` (tier 0: in call?, mic, camera, sharing).
2. **Join.** Parse the link (Zoom `zoom.us/j/…` → `zoommtg://`, Teams `teams.microsoft.com/l/meetup-join` → `msteams://`, Meet → browser URL) and open it through an injected opener (rung T0). Only https links on the three known host families are accepted; any other host is E_DENIED. A link taken from untrusted content needs confirmation (declare it so the T-016 gate applies). Pre-join (name, mic/camera off by default) via AX (T4).
3. **Controls.** Rung T4 through injected AX primitives with the app's own hotkeys as the first attempt where documented (Zoom ⌘⇧A / ⌘⇧V, Teams ⌘⇧M / ⌘⇧O). After every action read the real state via AX (button title/value). If state cannot be read, return E_PARTIAL, never "done". Meet in a browser is driven through the agent browser only if it already owns that tab; otherwise unsupported with an explanation.
4. **Share.** Window/screen picker may need T5; the capability allows T5 only through the computer-use loop's input lock and verifies the "you are sharing" indicator afterwards. Sharing a window whose title contains a credential pattern is refused.
5. **Safety.** Turning mic or camera off is tier 1 and needs no confirmation. Turning the camera on and starting a share are tier 2 (voice may approve tier 2 with a spoken read-back, per policy).
6. Tests use fake AX trees and fake openers only.

## Acceptance
- [ ] Link parsing for the three providers plus rejection of other hosts (tests).
- [ ] Each control reads back state; unreadable state returns E_PARTIAL (tests).
- [ ] Share path takes the input lock and verifies the indicator (test).
- [ ] Untrusted link requires confirmation (test through the declared trigger).
- [ ] README lists manual live checks per app.
- [ ] Lint, typecheck, full suite pass.

## Out of scope
Recording, transcription, calendar parsing beyond accepting an event's link argument.
