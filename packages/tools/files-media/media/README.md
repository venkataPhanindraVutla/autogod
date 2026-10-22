# `packages/tools/files-media/media`

**Responsibility:** Transport control, image edits, background removal, screen capture and recording (UC-MED-001 to 007). Owning task: T-300.

| Capability | Tier | Rungs | Engine |
|---|---|---|---|
| `media.player.state` | 0 | T2 | `osascript` (Music, Spotify); Linux: MPRIS through `playerctl` (`spotify` by name, `music` means the active player); Windows: SMTC sessions through the helper's `smtc.state` and `smtc.control` (`spotify` matches the app id, `music` is the current session; no volume, so `volume` is `E_UNSUPPORTED`) |
| `media.player.control` | 1 | T2 | `osascript`: play, pause, next, previous, seek, volume; state read back |
| `media.image.edit` | 1 | T0 | `sharp` (libvips, every OS; it replaced `sips`): crop, rotate, resize, flip, grayscale. png, jpeg, tiff and gif; bmp is `E_UNSUPPORTED` |
| `media.image.remove_background` | 1 | T0 | macOS helper `vision.background.remove` (Vision foreground mask, macOS 14+) |
| `media.screen.capture` | 1 | T0 | `screencapture` (full, window, region; file or clipboard). Linux: `E_UNSUPPORTED` until the helper has the xdg-desktop-portal Screenshot method; Windows: the helper's `screen.capture` (GDI and `PrintWindow`, png only, file or clipboard, no permission probe) |
| `media.screen.record` | 2 | T0 | `screencapture -v -V` (start, stop; 300 s cap). Linux and Windows: `E_UNSUPPORTED` |

**Server entry.** The tools are part of the existing `files-media` server (`../server.ts`), not a separate `media` entry: they share its granted roots, and the only extra need is the helper binary, declared as `optionalEnv: OMNIS_MACOS_HELPER` on that entry. Without the helper, background removal, capture and recording answer E_UNSUPPORTED with the reason, and the rest of files-media is unaffected.

**Helper access.** files-media may not import native-os. `src/helper-client.ts` spawns the binary named by `OMNIS_MACOS_HELPER` and speaks the JSON stdin/stdout protocol, as the comms gateway's keychain-store does. The child gets `PATH` only. Methods used: `permissions.probe` (Screen Recording state, read without prompting) and `vision.background.remove` (`Sources/Vision.swift`).

**AppleScript.** Each player script is a fixed constant that reads its values from `on run argv`; only the application name (a two-value enum) is placed in the text. Scripts test `is running` first, because `tell application` would launch a player. Track titles and artists come back as data and the result is tagged `untrusted: tool_output`.

**Read-back.** Transport: the state after the action must show it (playing, paused, new track, position within 2 s, exact volume), else E_PARTIAL with before and after. Image edit: the output size is read with `sips -g` and compared with the size computed from the operations; a mismatch rolls the file back and returns E_PARTIAL. Capture and recording: the file must exist with bytes; clipboard capture checks `clipboard info`.

**Writes.** A new file by default (`-edited`, `-cutout`, numbered when taken). An existing output is replaced only with `overwrite: true`, and the journal keeps a versioned copy (`undoMedia(undo_handle)` restores it or deletes a new file). Paths are realpath'd against the granted roots; outside them is E_DENIED and policy raises `path_outside_root` to tier 3.

**Permissions.** Capture and recording probe Screen Recording first, on a dry run too, and refuse with E_DENIED naming it. Transport answers E_DENIED naming Automation when macOS returns -1743.

**Limits (documented, not faked).**
- System audio is not recorded: `screencapture` cannot, and ScreenCaptureKit would be a separate helper capability. Asking for it is E_UNSUPPORTED.
- Playback speed is not scriptable in Music or Spotify, so UC-MED-002 covers seek and volume. Browser media is out of scope here.
- Filters: grayscale only. Output formats: png, jpeg, tiff, gif (libvips has no BMP codec in the prebuilt `sharp`).
- Background removal needs macOS 14 or later, and an image with a clear subject. There is no network fallback.
- `media.screen.record` is tier 2 and does not declare `media_capture_on`: nothing is broadcast (ADR-0007). One recording runs at a time and is held in the server process, so a recording does not survive a server restart (the movie file stays, and its undo handle deletes it).

Tests use injected executors, a fake recorder and the real helper in fixture mode (`OMNIS_VISION_FIXTURE`, `OMNIS_PERMISSION_FIXTURE`); they never touch the screen, audio, players or network.
