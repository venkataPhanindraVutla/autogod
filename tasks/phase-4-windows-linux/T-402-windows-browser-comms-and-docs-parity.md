# T-402 Windows browser, comms and docs

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave B, after T-411) |
| Depends on | T-400, T-405, T-411 |
| Target path | `packages/tools/browser`, `packages/tools/comms`, `packages/tools/docs`, `apps/shell/ui` (strings) |
| Size | M |

## Goal
Browser, comms and docs capabilities work on Windows: the browser bridge registration, the meeting openers, LibreOffice discovery, and OS-neutral UI text.

## Requirements
1. **Browser bridge.**
   - The native-messaging host is registered under `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.omnis.bridge`, and the Edge equivalent, through the helper (`registry.set_user_key`, restricted to these exact key paths). The manifest file is in the data dir, and the host launcher is `.cmd`.
   - Replace the existing win32 `E_UNSUPPORTED` test.
   - The agent browser defaults `OMNIS_CHROMIUM_PATH` to an installed Edge or Chrome when it is unset. Report the env change to the integrator.
2. **Meetings.** The opener uses `ShellExecuteExW` through the helper (`apps.open_url`) for `zoommtg://`, `msteams://` and https meeting URLs. Bundle-id and hotkey tables gain Windows entries; GUI ports stay unavailable.
3. **Docs.** LibreOffice is found at `%ProgramFiles%\LibreOffice\program\soffice.exe` or on PATH, and `pdftotext` on PATH. The `UserInstallation` URI uses `pathToFileURL`.
4. **Credentials.** The comms OAuth store and the harness broker use the helper's Credential Manager backend. Only the env alias changes (T-403).
5. **UI.** "Keychain", "macOS" and "this Mac" strings become platform-aware through a small `systemNames()` helper: "Keychain" or "Credential Manager" or "Secret Service", and "this Mac" or "this PC" or "this computer".
6. **From T-411.**
   - **Bridge secret.** The harness resolves the `omnis-bridge` credential through the broker into `OMNIS_BRIDGE_SECRET` for the browser-bridge server, on every platform. The manifest already lists it as `optionalEnv`.
   - **Meetings opener.** The harness-composed meetings server uses the platform opener: macOS `open`, Linux `xdg-open`, Windows the helper's `apps.open_url`. Today only the standalone server does.
   - **Helper methods.** If you need `registry.set_user_key` or `apps.open_url`, add them to `omnis-helper-windows`, restricted and fake-tested.
7. **Tests.** Every item is unit-tested with an injected `win32` platform and fakes. Add the manual Windows steps to `tasks/TODO.md` §3.

## Acceptance
- [ ] The browser-bridge registration path is tested; arbitrary registry keys are refused.
- [ ] UI strings switch per platform (test).
- [ ] The macOS and Linux suites stay green.
