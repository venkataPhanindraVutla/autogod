# T-300 Media tools

| Field | Value |
|---|---|
| Phase | Phase 3 (wave A) |
| Depends on | T-100, T-107, T-112, T-127 |
| PRD use cases | MED-001 … MED-007 |
| Target path | `packages/tools/files-media/media`, `packages/tools/native-os/helpers/macos-swift/Sources/Vision.swift` |
| Size | L |

## Goal
Media transport, image edits, local background removal, screen capture and recording, each with read-back.

## Requirements
1. **Transport (MED-001/002):** `media.player.control` (tier 1; play, pause, next, previous, seek, volume) and `media.player.state` (tier 0) for Music and Spotify via AppleScript (`osascript` through the injected executor, rung T2). State is read back after every action. A player that is not running returns E_UNSUPPORTED (no auto-launch). Browser media is out of scope here.
2. **Image edits (MED-003/004):** `media.image.edit` (tier 1; crop, rotate, resize, flip, basic filters) on files under granted roots through `sips` (T0) or the existing `files.convert.image` engine; writes a new file by default (undo = delete it), overwrite only with `overwrite: true` (versioned copy kept).
3. **Background removal (MED-005):** `media.image.remove_background` (tier 1) runs locally through the helper: Vision `VNGenerateForegroundInstanceMaskRequest` via `Runtime.swift` (macOS 14+), output PNG with alpha. Older macOS or failure → E_UNSUPPORTED; no network fallback in this task.
4. **Capture (MED-006):** `media.screen.capture` (tier 1; full, window, region; to file or clipboard) via `screencapture`; needs Screen Recording permission (probe first; E_DENIED naming it).
5. **Recording (MED-007):** `media.screen.record` (tier 2, `media_capture_on` does not apply: nothing is broadcast) via `screencapture -v` with a duration cap and stop; output under a granted root. Requires Screen Recording permission. System-audio capture is documented as unsupported in this rung.
6. Ids follow `domain.area.verb`; add a `media` server entry to `config/tool-servers.json` (or extend files-media's server entry; decide and document).
7. Tests use injected executors and fixture helper modes only.

## Acceptance
- [ ] Transport state read back after each action (tests per verb).
- [ ] Background removal runs locally (helper fixture test; no network call possible from the path).
- [ ] Capture and recording refuse without Screen Recording permission (tests).
- [ ] Image edit never overwrites without the flag; undo works (tests).
- [ ] Traceability rows MED-001…007 filled with real ids; golden tasks for each UC added to the phase-1-style suite.
- [ ] Lint, typecheck, full suite pass.
