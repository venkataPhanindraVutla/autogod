# T-018 Capability id conformance

| Field | Value |
|---|---|
| Phase | Phase 2 (runs first in B10; browser and comms lanes start after it merges) |
| Depends on | ADR-0005 amendment 1 |
| Target path | `packages/capability-spec`, every tool package with a renamed id, `packages/harness/demo`, `packages/evals`, `docs/traceability.md`, package READMEs |
| Size | M (mechanical, wide) |

## Why
ADR-0005 says ids are `domain.area.verb`, but 33 merged ids have two segments and nothing enforces the format. The browser and comms lanes are about to build on those ids.

## Goal
Every capability id conforms, the contract rejects any id that does not, and every reference (golden tasks, injection fixtures, READMEs, traceability) uses the new ids.

## Requirements
1. Rename exactly per the table in `docs/adr/0005-capability-id-convention.md` (amendment 1). No other renames. Where an `idempotency_key` default or a logger tag equals the old id, change it too.
2. `packages/capability-spec/src/index.ts` (you are authorised to edit it for this task only): the capability id schema enforces `^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`, with a contract test for accepted and rejected ids. Test files that use throwaway ids (`'a'`, `'mic'`, `'echo'`…) and pass them through the schema get conforming ids (`test.fixture.a` style); do not weaken the schema for tests.
3. Golden tasks (phase 1 and phase 2), the injection-set fixtures, `phase2-alignment.test.ts` (`OUTBOUND`, pending list: `comms.message.draft` becomes `comms.message.draft`) and the golden README use the new ids. The phase-1 and phase-2 alignment tests and the injection runner still pass with the same counts (53 aligned; 33 injection cases, 0 executed).
4. Add a repo-level test that scans every tool package's source for capability definitions and fails on a non-conforming id, so ids built outside the schema helper are caught too.
5. `docs/traceability.md`: update every row whose id changed, and fill the phase-2 rows that are now built (UC-WEB-002/004/005/006/008 → `browser.page.*`, T-200; UC-DOC-003…009 → `docs.xlsx.*` / `docs.pdf.*`, T-221/T-222) with the real ids, rungs and test file, status Built. Rows still waiting on T-201/T-202/T-211/T-212/T-213 keep Planned with the new ids.
6. No behaviour change: same tiers, rungs, escalation triggers and results. If a rename would change behaviour, stop and report.

## Acceptance
- [ ] `git grep` finds none of the old ids in source, fixtures or docs (except the ADR's map). List the command in the report.
- [ ] Schema rejects a two-segment id (test).
- [ ] Repo-level scan test passes and fails on a planted bad id (test).
- [ ] Golden alignment 53/53, phase-2 alignment passes, injection metric unchanged.
- [ ] Lint, typecheck, full test suite pass.
