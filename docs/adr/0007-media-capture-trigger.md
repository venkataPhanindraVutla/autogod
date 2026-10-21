# ADR-0007 — `media_capture_on` escalation trigger

**Status:** Accepted · **Date:** 2026-10-22

## Context
T-213 meeting controls are one capability, `comms.meeting.toggle`, with `device` and `state` arguments. Turning a microphone or camera **off** only reduces exposure. Turning one **on** broadcasts the user's voice or image to other people, which is closer to an outbound send. No existing trigger expresses this, so camera-on was left at tier 1.

## Decision
Add `media_capture_on` to `ESCALATION_TRIGGERS` in `capability-spec`. It is active when an action turns on a microphone, camera or screen capture that other people can receive, and it raises the tier to 2. `comms.meeting.toggle` declares it (`state: on`); `comms.meeting.share` is already tier 2, and the contract only accepts an escalation that raises the tier above the base, so share does not declare it; the policy matcher still recognises share targets for any future capability below tier 2 that declares the trigger. Turning devices off stays tier 1 with no confirmation.

`comms.meeting.stop_share` (tier 1) is added and is the undo handle for `comms.meeting.share`.

## Consequences
Unmuting in a call now asks for confirmation in `ask` mode (or notifies in `notify` mode). Voice may approve it (tier 2) with a spoken read-back. Future recording and screen-capture capabilities that publish to others use the same trigger.
