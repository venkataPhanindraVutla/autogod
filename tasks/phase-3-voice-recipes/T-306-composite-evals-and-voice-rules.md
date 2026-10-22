# T-306 Composite evals and voice rules

| Field | Value |
|---|---|
| Phase | Phase 3 (wave B) |
| Depends on | T-020, T-300, T-301, T-302 |
| Target path | `packages/evals` |
| Size | M |

## Goal
Gate-3 evidence: UC-CMP-001 (meeting prep) and UC-CMP-003 (media package) golden tasks aligned with tool code, plus an eval suite proving the voice rules.

## Requirements
1. **CMP-001:** calendar read → file search → mail search → doc build → open notes → join meeting at start time (armed consent, per meeting). Graph with real ids (`util.calendar.run`, `files.search.query`, `comms.message.search`, `docs.docx.create`, `comms.meeting.join`, …), tiers from code, phrasing variants.
2. **CMP-003:** media package: convert/trim with `files.convert.av`, thumbnail with `media.image.edit`, upload via the browser ending at a draft (never publish) — the publish step must not exist in the graph and a policy test proves a publish click would be tier 3.
3. **Voice rules suite:** through the T-020 runtime on fakes: voice cannot approve tier 3 (every tier-3 node in the phase-1/2/3 golden set), voice tier 2 needs the exact read-back, persona switch yields identical decisions across the whole golden set, clarity override applied to tier-3 utterances for every persona.
4. Alignment tests in the existing style; no pending ids at gate time.

## Acceptance
- [ ] CMP-001 and CMP-003 align with tool code, no pending ids (tests).
- [ ] Voice tier-3 approval rejected across the golden set (test).
- [ ] Persona invariance across the golden set (test).
- [ ] Lint, typecheck, full suite pass.
