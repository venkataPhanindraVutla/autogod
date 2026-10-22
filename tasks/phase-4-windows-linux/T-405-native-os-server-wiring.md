# T-405 native-os server cross-platform wiring

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave B) |
| Depends on | T-403, T-410 |
| Target path | `packages/tools/native-os/server`, `packages/tools/gui-automation` (helper client only), `apps/shell/ui/src/onboarding` (status values) |
| Size | M |

## Goal
The native-os tool server drives whichever native helper exists for this OS: the Swift helper on macOS, `omnis-native-helper` on Linux and Windows. Each capability reports honestly what the platform supports.

## Requirements
1. **Locating and spawning the helper.**
   - Find the helper with `helperBinary()` from `@omnis/shared/platform`.
   - The child env comes from `baseEnv()` and `defaultSearchPath()`, replacing `PATH:/usr/bin:/bin`.
   - Group kills use `killTree()`, and `detached` is set only on Unix.
2. **Capabilities.**
   - On first use, call `helper.capabilities` and cache the answer per binary. Methods not listed return `E_UNSUPPORTED` with the reason "not available on <os>".
   - The Swift helper does not implement `helper.capabilities`; an "unknown method" reply means all methods are supported.
3. **Per-platform semantics.**
   - **Per-app volume:** `native.audio.app_volume` uses `audio.apps.list` and `audio.apps.set_volume` when available (Linux, and Windows later). It stays `E_UNSUPPORTED` on macOS.
   - **Spaces:** `native.space.*` stays `E_UNSUPPORTED` unless the helper lists `spaces.*`. Windows virtual desktops come in T-400.
   - **Power fallback:** the local `pmset` fallback in `power.ts` runs only on darwin. Elsewhere, a missing helper means `E_UNSUPPORTED`.
   - **Mount points:** use what the helper returns, not hard-coded `/Volumes/`.
   - **Messages:** user-visible text says "this system" instead of "macOS" where the limit is not macOS-specific.
4. **Permissions.** Onboarding treats `not_applicable` as "not needed on this system": no card, and no JIT block. `PERMISSION_FOR_CAPABILITY` only applies on macOS.
5. **Config.** The manifest `native-os` entry lists `OMNIS_NATIVE_HELPER` (alias accepted, per T-403). `gui-automation` stays darwin-only until AT-SPI/UIA exist.
6. **Tests.**
   - The Swift-compiling native-os tests get `skipIf(process.platform !== 'darwin')`.
   - A new contract suite runs the same server-level cases against:
     - the Swift helper on macOS;
     - the Linux helper binary inside the Linux container, using fixtures;
     - a fake helper that lists limited capabilities (on any OS).

7. **From T-410** (the Linux helper README has the details):
   - **Environment.** The helper's child env on Linux must pass through `HOME`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `XDG_DATA_DIRS` and `XDG_DATA_HOME`. Add these to `baseEnv()` for the helper on Linux. Without them most groups degrade to `E_UNSUPPORTED`.
   - **Capabilities.** `helper.capabilities` replies with `after.methods`, a sorted string array.
   - **Power profile.** `power.profile` can report `high_performance`. Widen `readingFromHelper` in `power.ts` to accept it.
   - **Battery.** `power.battery` is `E_UNSUPPORTED` on desktops. The power read must still return the resources reading, with the battery marked absent.
   - **Calendar.** `utilities.calendar.*` is advertised but always `E_UNSUPPORTED` on Linux. Return its reason unchanged.
8. Remove the `--exclude packages/tools/native-os/server/**` from `docker/linux-test.sh` once the skips are in place.

## Acceptance
- [ ] The same server tests pass against the Swift helper (macOS) and the Linux helper (container, fixtures).
- [ ] Capability gating returns `E_UNSUPPORTED` with an OS reason for unlisted methods (test).
- [ ] `not_applicable` permissions never show a card (UI test).
- [ ] Full suite green on macOS and in `docker/linux-test.sh`.
