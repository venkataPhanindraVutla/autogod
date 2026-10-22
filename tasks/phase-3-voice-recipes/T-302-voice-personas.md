# T-302 Voice personas

| Field | Value |
|---|---|
| Phase | Phase 3 (wave A; voice session wiring is T-301) |
| Depends on | `docs/personas.md` |
| Target path | `packages/persona-catalog` |
| Size | M |

## Goal
The persona catalog as validated data plus the pure functions voice needs: resolve the active persona for a context, build the session delivery config, and apply the clarity override.

## Requirements
1. **Catalog:** the ten personas in `docs/personas.md` as JSON files, validated by a Zod schema (all fields in the spec; `neutral_for_confirmations` is the literal `true`). Candidate base voices are configuration data (a list in the catalog with audition overrides), never hard-coded in code paths.
2. **`resolvePersona(prefs, context)`:** applies "keep it professional", work profile, screen share (text-only), active call (silent, notifications), people-nearby (whisper or text-only), time-of-day defaults. Returns `{ persona, mode: 'voice' | 'whisper' | 'text_only' | 'silent' }`.
3. **`sessionDelivery(persona, sliders)`:** returns `{ voice, instructions, speed }` for a Realtime `session.update` or TTS fallback. Instructions always include the always-an-AI line and the warm-not-explicit rule.
4. **`renderUtterance(segments)`:** segments tagged `confirmation_tier3 | error | recipient | path | amount | plain`; every non-plain segment is marked for the neutral register; output shape is what T-301 sends.
5. **Custom style validator:** deterministic rules rejecting sexual content, impersonation or celebrity sound-alikes, claims of being human, and any instruction about confirmations, approvals, tiers or hiding information. Returns the rule that matched; never echoes the rejected text into logs.
6. **Audition:** fixed sample sentence; feedback (`sounds_right | not_quite`) stored locally in a JSON file under the per-user runtime dir; no network.
7. **Policy invariance test:** run the phase-1 and phase-2 golden graphs through `evaluateGraph` once per persona (persona passed only to the voice layer) and assert identical decisions; and a type-level/test check that no policy, executor or runtime API accepts a persona.

## Acceptance
- [ ] All ten personas validate; a malformed persona fails with the field named (tests).
- [ ] Context fallback cases (tests per rule).
- [ ] Clarity override marks every non-plain segment neutral for every persona (test).
- [ ] Custom validator rejects each disallowed category and accepts benign styles (tests).
- [ ] Persona switch produces identical policy decisions across the golden set (test).
- [ ] Lint, typecheck, full suite pass.
