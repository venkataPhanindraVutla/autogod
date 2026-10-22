# `apps/shell/ui`

**Responsibility:** React, TypeScript, Tailwind and shadcn UI. Mock data until T-305.

**Owning tasks:** T-014, T-305, T-501, T-503, T-504

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

**Workspace name:** `@omnis/shell-ui`.

## Mock shell

Tray, command bar, timeline, confirm sheet and takeover panel render from `src/fixtures/shell.ts`. Nothing in this package imports the harness. Real IPC arrives in T-305.

```bash
pnpm --filter @omnis/shell-ui dev
```

Light and Dark sit in the header. Tier-3 confirmations list every target. An empty target list says so, instead of offering a confirm with nothing to inspect.

shadcn pieces live in `src/components/ui` (`button`, `input`, `scroll-area`, `sheet`). They use relative imports because the root Vitest config does not define the `@/` alias.

## Voice (T-301)

`src/voice` holds the WebRTC client (`createVoiceClient`), the orb and `VoicePanel`. IPC and WebRTC are injected, so it imports no harness code. Mount point: `Shell` takes an optional `voice` node. T-305 wires the Tauri push-to-talk event to `client.pressTalk()` / `releaseTalk()` and forwards `voice.narration` stream events to `client.handleNarration()`.
