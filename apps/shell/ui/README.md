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
