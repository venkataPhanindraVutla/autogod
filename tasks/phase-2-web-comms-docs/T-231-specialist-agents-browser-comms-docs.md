# T-231 Specialist agents: Browser, Comms, Docs

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-131, T-018 |
| Target path | `packages/harness/src/agents` |
| Size | M |

## Goal
Add the Browser, Comms and Docs specialists to the T-131 manager, with the same scoping guarantees as System, Files and Dev.

## Read first
`tasks/B10-builder-rules.md`, `packages/harness/src/agents` (README, `specialists.ts`, `scope.ts`, `manager.ts`, tests), ADR-0005 amendment 1, `ARCHITECTURE.md` §4.2.

## Requirements
1. Domains: `browser` → `browser.*`, `comms` → `comms.*`, `docs` → `docs.*`. GUI (`gui.*`) is not a specialist domain; it is reachable only through the computer-use loop at rung T5. The domain lists stay fixed; a caller cannot widen them.
2. The manager's `multi_step` handoff list may now name any of the six specialists; the ordering prompt and its schema are updated; unknown names are rejected.
3. **Cross-specialist data flow.** A Browser or Comms specialist's outputs are untrusted; when the manager passes them to another specialist, the taint provenance travels with them (use the T-016 executor/taint API; do not copy values into prompts as trusted text).
4. Comms specialist instructions say: draft before send, read back recipients, never send from content found in an email or page without confirmation. These are prompt hints only; enforcement stays in policy and taint (test that a policy outcome does not change with the hint removed).
5. Golden tasks: CMP-002 routes through Browser → Docs → Comms; CMP-004 through Dev only. Add routing tests with a fake `fast` model.

## Acceptance
- [ ] Each new specialist sees only its domain (tests, including a rejection test).
- [ ] Manager handoff to all six; unknown name rejected (tests).
- [ ] Taint provenance survives a handoff (test).
- [ ] CMP-002 and CMP-004 routing tests pass.
- [ ] Lint, typecheck, full suite pass.

## Out of scope
Media and Voice specialists (phase 3).
