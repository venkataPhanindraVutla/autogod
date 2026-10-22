# T-501 Onboarding and permissions flow

| Field | Value |
|---|---|
| Phase | Phase 5 — Product (B14 wave A) |
| Depends on | T-305, T-308, T-100 (permission probe) |
| Target path | `apps/shell/ui/src/onboarding/` (new), `apps/shell/ui/src/panels`, `apps/shell/src-tauri/src` |
| Size | M |

## Goal
On first launch, a short guided setup gets Omnis usable. Each macOS permission is asked for only when the feature that needs it is first used. A denied permission gives a clear message and a one-click way to fix it.

## Requirements
1. **First run.** Show onboarding when the settings flag `onboarded` is false; it is persisted by `settings.rs`. The steps can be skipped and resumed from Settings.
   1. **Welcome:** what Omnis does; that it runs locally; the kill switch chord (read from the shortcut config, not hard-coded).
   2. **API key:** reuse `ApiKeyPanel`.
   3. **Granted folders:** add or remove roots through a native folder picker; persisted to settings.
   4. **Voice:** reuse T-308's settings components for mode, STT engine, native voice and the Premium voice hint. Model install happens only through its explicit Install button, with sizes shown.
   5. **Permissions overview:** status only; nothing is requested from this screen.
2. **Permission status.**
   - The Rust command `permissions_status` runs the main helper (`OMNIS_MACOS_HELPER`) for one bridge request, `permissions.probe`. It returns `accessibility`, `screen_recording`, `microphone` and `automation`, each `granted|denied|restricted|not_determined`.
   - Add speech recognition status if `SpeechAnalyzer` needs it. Verify this from Apple's docs, and probe it through the voice helper's `status` if so; report a protocol need to the integrator rather than changing appendix A.
   - The probe never prompts.
3. **Just in time.**
   - Microphone: before the first push-to-talk, show a one-time explainer ("Omnis listens only while you hold the key"). The OS prompt then comes from the voice helper when capture starts.
   - Other permissions: when a task step fails with `E_DENIED`, the UI looks up the permission in a table `PERMISSION_FOR_CAPABILITY`, keyed by capability id prefix. Examples: `gui.*` → accessibility; `media.capture.*` and `media.recording.*` → screen_recording; scripted app control → automation.
   - The UI then shows a card: why the permission is needed, "Open System Settings" and "Check again".
   - A test asserts that every capability id served by the macOS helper is either in the table or explicitly listed as needing none.
4. **Open System Settings.** The Rust command `open_privacy_pane {name}` maps each name to a fixed `x-apple.systempreferences:` URL and opens it. It accepts no other input and opens no arbitrary URL.
5. **Degrade.** A denied permission disables only the features that need it, with the reason shown where the user tried to use them. Nothing retries in a loop.
6. **Tests:** fake bridge and fake Rust commands.
   - Onboarding flow and resume.
   - The probe is never called with the "ask" variant.
   - The JIT card appears on `E_DENIED` for a mapped capability.
   - The deep-link map is closed (unknown names are rejected).
   - The table covers all helper capability ids.

## Acceptance
- [ ] Each permission is requested only when its feature is first used (tests).
- [ ] A denied permission degrades with a clear message and an "Open System Settings" action (tests).
- [ ] No arbitrary URL can be opened (Rust test).
- [ ] Lint, typecheck, full suite and `cargo test` green; README updated with a manual check (fresh data dir, then walk through onboarding).
