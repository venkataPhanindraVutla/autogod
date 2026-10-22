# T-504 Accessibility and settings polish

| Field | Value |
|---|---|
| Phase | Phase 5 — Product (B14 wave B, after T-501 and T-503 merge) |
| Depends on | T-305, T-308, T-501, T-503 |
| Target path | `apps/shell/ui` |
| Size | M |

## Goal
One Settings window holds everything the user can configure, and every panel works with the keyboard and VoiceOver.

## Requirements
1. **Settings window.** Sections:
   - General: granted folders, tier-2 mode.
   - Voice: from T-308.
   - Permissions: from T-501.
   - Privacy: diagnostics, from T-503.
   - Activity: the ledger viewer.
   - Shortcuts: a read-only list of the chords from config.
   - API key.

   Move the existing pieces; don't duplicate them. Settings changes made by voice remain impossible.
   Voice settings (T-308) currently live in the UI's `localStorage`. Move them into `settings.rs` so the daemon and shell read one source, and migrate any existing values once.
2. **Keyboard.**
   - Logical tab order in every panel.
   - The confirm sheet traps focus, Escape rejects nothing silently (Escape closes and leaves the task waiting), and focus returns to its origin.
   - The command bar is reachable with one chord.
   - No action is mouse-only.
3. **Screen readers.**
   - The voice orb exposes its state through an `aria-live` region (listening, thinking, speaking).
   - Timeline steps are a list with status text, not color alone.
   - Tier-3 confirmations are announced assertively.
4. **Motion and contrast.**
   - Respect `prefers-reduced-motion`.
   - Text and controls meet WCAG AA contrast in light and dark.
5. **Audit.** An automated audit runs `axe-core` over every panel in its fixture states (idle, running, confirm tier 2 and tier 3, takeover, onboarding, settings sections, ledger). It reports zero serious or critical violations.
6. **Tests.** jsdom with Testing Library: keyboard-only walkthroughs of the onboarding flow, the confirm sheet (approve and reject) and the settings sections; the audit test.

## Allowed new dev dependencies
`axe-core`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`. The integrator updates the lockfile.

## Acceptance
- [ ] Automated accessibility audit: zero serious or critical violations (test).
- [ ] Keyboard-only navigation works for all panels (tests).
- [ ] Lint, typecheck, full suite green; README lists a manual VoiceOver check.
