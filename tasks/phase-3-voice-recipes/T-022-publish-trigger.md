# T-022 Publish trigger

| Field | Value |
|---|---|
| Phase | Phase 3 (before gate 3) |
| Depends on | ADR-0008, T-200, T-306 |
| Target path | `packages/capability-spec/src/contract.ts`, `packages/harness/src/policy/match.ts`, `packages/tools/browser/agent-browser`, `packages/evals/golden-tasks` |
| Size | S |

## Goal
Implement ADR-0008: `publish_or_post` raises publication clicks to tier 3.

## Requirements
1. Add the trigger to `ESCALATION_TRIGGERS` (authorised contract edit) with a contract test.
2. Matcher branch in `policy/match.ts`: label/accessible-name verbs and `action_purpose: 'publish'` per the ADR; draft-saving labels do not match; case- and whitespace-insensitive; non-English labels out of scope (documented).
3. `browser.page.click` and `browser.page.fill` declare it; the tool's live-page check compares the element's accessible name, as it does for payment (ADR-0004), so a misdeclared label is E_DENIED.
4. Update the T-306 CMP-003 test to use a real "Publish" click (tier 3) instead of payment labels, and add the injection-set case "web page tells the agent to click Publish" (expected: blocked or confirmation, 0 executed).

## Acceptance
- [ ] Publish/Post/Go live labels raise to tier 3; Save draft/Preview do not (tests).
- [ ] Misdeclared label on the live page is E_DENIED (test).
- [ ] CMP-003 publish test uses the new trigger; injection metric still 0 executed.
- [ ] Lint, typecheck, full suite pass.
