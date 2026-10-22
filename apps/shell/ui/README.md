# `apps/shell/ui`

**Responsibility:** React, TypeScript, Tailwind and shadcn UI. Live daemon state through the Tauri bridge (T-305); fixtures only for tests and `?mock=1`.

**Owning tasks:** T-014, T-305, T-501, T-503, T-504

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. The only harness import is `import type ... from '@omnis/harness/ipc'` (types, erased at build, so the bundle carries no Node code).

**Workspace name:** `@omnis/shell-ui`.

## Layout

| Path | Role |
|---|---|
| `src/model.ts` | `ShellView`, the one shape every panel renders, and `ShellActions`. |
| `src/ipc/bridge.ts`, `tauriBridge.ts` | `IpcBridge` interface and the Tauri implementation (`invoke('ipc_call')`, `listen('omnis://event')`). |
| `src/ipc/liveState.ts`, `controller.ts` | Task events reduce to a `ShellView`; the controller owns calls (`task.submit`, `task.answer`, `task.confirm`, `task.reject`, `task.resume_human`, `task.cancel`) and catches up with `task.list` and `task.status` on start. |
| `src/panels/Shell.tsx` | Tray, command bar, timeline, confirm sheet, takeover panel. |
| `src/panels/LedgerPanel.tsx`, `DiagnosticsPanel.tsx`, `AuditPanels.tsx`, `auditController.ts` | T-503. The read-only ledger viewer (paged, task filter, verification on open announced as a polite status, Export reveals the file in Finder) and the opt-in diagnostics switch (click or key only). `Shell` mounts `<AuditPanels />` through its `audit` prop. |
| `src/host/BridgeContext.tsx` | `usePushToTalk(onPushToTalk)` with `press` or `release`, and `useCommandBarShown`. For T-301. |
| `src/host/VoiceHost.tsx` | Mounts T-301's `VoicePanel` through `Shell`'s `voice` prop; push-to-talk and `voice.narration` reach its client. |
| `src/fixtures`, `src/dev`, `src/testing` | Fixtures, the `?mock=1` app, test fakes. Not production paths; a test fails if production code imports them. |

The confirm sheet sends `method: 'click'` for a pointer click and `'key'` when the button is activated from the keyboard. It cannot send `voice`.

## Run

```bash
pnpm --filter @omnis/shell-ui dev          # then open http://localhost:1420/?mock=1 for the fixture shell
```

Without `?mock=1` the page expects the Tauri host (it calls `invoke`). shadcn pieces live in `src/components/ui`; they use relative imports because the root Vitest config does not define the `@/` alias.

## Voice (T-301)

`src/voice` holds the WebRTC client, the orb and `VoicePanel`. `src/host/VoiceHost.tsx` builds the real panel (IPC through the bridge) and `App` passes it to `Shell`'s `voice` prop. The host push-to-talk event drives `pressTalk()`/`releaseTalk()`, and `voice.narration` stream events go to `handleNarration()`.

## Local voice (T-308)

`src/voice/localClient.ts` is `createLocalVoiceClient`, the same surface as `createVoiceClient`; `VoicePanel` picks it by `voice.mode` (`local` or `realtime`, from Voice settings, kept in `localStorage` with a try/catch fallback). Press sends `stop`, reads `voice.local_config`, then `listen.start`; release sends `listen.stop`. On `listen.final`: a stop phrase cancels; a pending voice approval relays `voice.tool_call {tool:'approve'}` and speaks the reply neutrally; anything else goes to `voice.turn` and the returned segments are spoken. Narration is spoken directly, with no model call. `helperLink.ts` frames the helper's lines (`event` names, replies carry no `event`), `localSettings.ts` holds settings, models, prepare and audition, and `VoiceSettings.tsx` is the panel (mode, engine, persona voice, system voice with quality and a Premium/Enhanced hint, model sizes with an explicit Install, Prepare voices, Audition). The bridge gained `voiceIoSend` (Tauri command `voice_io_send`) and `onVoiceIo` (event `voice-io`).

## Onboarding and permissions (T-501)

`src/onboarding` holds the first-run flow and the permission cards; `Shell` only mounts them through its `onboarding` prop. The host commands (settings, folder picker, permission status, System Settings) sit in `hostApi.ts` / `tauriHost.ts`, separate from `IpcBridge`. There is deliberately no "request permission" call.

| File | Role |
|---|---|
| `flow.ts`, `OnboardingPanel.tsx` | Five steps (welcome, API key, folders, voice, permissions overview), persisted as `onboarded` and `onboarding_step`; skip and resume. The API key and voice steps reuse `ApiKeyPanel` and `VoiceSettingsPanel`. |
| `permissions.ts` | `PERMISSION_FOR_CAPABILITY` (longest capability-id prefix wins), `NEEDS_NO_PERMISSION`, the controller that turns an `E_DENIED` task event into a card, and the microphone gate. |
| `PermissionCard.tsx` | The card (why, Open System Settings, Check again) and the one-time microphone explainer. |
| `OnboardingHost.tsx` | Wires the controllers to daemon task events and window focus (one status read, no loop). |

`VoiceHost` takes an optional `micGate`: the first press shows the explainer instead of starting capture, and a press is held back while the microphone is known denied. `onboarding.test.ts` covers the flow, resume, the probe taking no arguments, the cards, the gate and a source scan that every capability id in `native-os`, `gui-automation` and `media` is mapped or listed as needing none.
