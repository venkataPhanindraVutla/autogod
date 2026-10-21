# `packages/tools/gui-automation`

Tool-layer primitives for the GUI rungs. No model calls: the vision loop lives in `packages/harness/src/computer-use`.

| Folder | Rung | Capabilities |
|---|---|---|
| `ax/` | T4 | `gui.ax.find`, `gui.ax.read_value` (tier 0); `gui.ax.press`, `gui.ax.set_value` (tier 2) |
| `vision/` | T5 | `gui.vision.screenshot` (tier 0); `click`, `type`, `key` (tier 2); `scroll` (tier 1). The executor raises each one level. |
| `input-lock/` | n/a | Single owner of mouse and keyboard. Holds the file the watchdog releases. Default `<os.tmpdir()>/omnis/input.lock` (per-user on macOS); the launcher must pass the same path to the watchdog's `--lock`. The default directory is created 0700 and refused (`E_DENIED`) if it is owned by another user or group/world writable. |

- A screenshot result is a path reference in a private 0700 directory, rotated to the last N. Image bytes never enter a result or a log.
- `type` results carry a character count, never the text. `set_value` carries a length and digest, and is read back (`E_PARTIAL` if the app kept another value).
- Auto-yield: the lock polls a physical-input counter every 50 ms (budget 200 ms) and checks it before every synthetic event. A rising count, a missing lock file (kill switch) or an unreadable counter releases the lock and aborts `lease.signal`. A yielded T5 action returns `E_DENIED` with `after: { yielded: true, reason }`. Long `type` text is sent in 32-character chunks so it stops at the next chunk.
- Swift: `native-os/helpers/macos-swift/Sources/GUI.swift` (`guiDispatch`). Fixture: `OMNIS_GUI_FIXTURE`. The live backend (AXUIElement, CGEvent, CGWindowListCreateImage) is compiled into every build, with no feature flag, and reaches its frameworks through `Runtime.swift` (dlopen/dlsym). With no fixture a call runs against the real OS after the Accessibility or Screen Recording gate; a framework that cannot be loaded is `E_UNSUPPORTED`. Live input is opt-in: with no fixture, press, set_value, click, type, key and scroll run only when `OMNIS_GUI_LIVE=1`; otherwise they return `E_UNSUPPORTED` ("live GUI input is disabled (OMNIS_GUI_LIVE not set)") and post nothing. The launcher (T-017) sets `OMNIS_GUI_LIVE=1` for production only; tests never do. Tests always set the fixture. Manual live checks (run by the user, with `OMNIS_GUI_LIVE=1` for the mutating ones): grant the helper Accessibility, then `gui.ax.find` on `com.apple.finder` (role `AXMenuBarItem`) and `gui.input.count` twice while moving the mouse (count rises). Screenshot capture is arm64 only and needs Screen Recording.
