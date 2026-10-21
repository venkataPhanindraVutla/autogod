# T-201 Browser extension and native messaging

| Field | Value |
|---|---|
| Phase | Phase 2 — Web, comms, docs, GUI fallback |
| Depends on | T-200, T-018 |
| PRD use cases | WEB-001, WEB-003, WEB-009 (session reuse part) |
| Target path | `apps/browser-extension`, `packages/tools/browser/user-bridge` |
| Size | L |

## Goal
Act in the user's own Chrome/Edge (their logged-in sessions) through an MV3 extension connected over native messaging, for tab lifecycle, tab groups, pins and incognito windows.

## Read first
`tasks/B10-builder-rules.md`, `packages/tools/browser/agent-browser` (README, `context.ts` page checks), ADR-0004, ADR-0005 amendment 1, `ARCHITECTURE.md` §7.3.

## Requirements
1. **Extension** (`apps/browser-extension`, TypeScript compiled with `tsc` only, no bundler, MV3): service worker using `chrome.tabs`, `chrome.tabGroups`, `chrome.windows`, `chrome.runtime.connectNative('com.omnis.bridge')`. Minimal permissions: `tabs`, `tabGroups`, `nativeMessaging`; no `<all_urls>` host permission in this task. Manifest and permission list are tested.
2. **Native host** (`user-bridge`): a stdio native-messaging host (4-byte length-prefixed JSON, 1 MB message limit) plus the host manifest generator for Chrome and Edge with `allowed_origins` pinned to the extension id. The host is also the MCP tool server for these capabilities. Every message carries a request id and a per-install shared secret generated on install and stored with `{{cred:omnis-bridge}}`; mismatches are dropped.
3. **Capabilities** (rung T3, bridge): `browser.tab.list` (0), `browser.tab.open` (1), `browser.tab.close` (1, undo = reopen via `sessions.restore` where available), `browser.tab.focus` (0), `browser.tab.pin` (1, undo), `browser.tab.group` (1; create, add, rename, colour, collapse; undo restores previous grouping), `browser.session.incognito_open` (1; needs "Allow in incognito", else E_DENIED with how to enable).
4. **Safety.** URLs go through the same checks as `browser.page.navigate` (http/https only, `payment_or_purchase` trigger). Tab titles and URLs read from the user's browser are `untrusted: { source: 'web_page' }`. Closing more than 10 tabs at once is tier 2 and the preview lists them.
5. **Disconnected.** If the extension is absent or the host is not registered, every capability returns E_UNSUPPORTED explaining the install step; no fallback to the agent browser.
6. Tests: fake `chrome.*` APIs for the extension, a fake stdio peer for the host; nothing touches a real browser or the user's profile. Install of the host manifest writes only to a temp dir in tests.

## Acceptance
- [ ] Native messaging framing round-trips and rejects >1 MB and bad secret (tests).
- [ ] Each capability against the fake extension, including undo for close, pin and group (tests).
- [ ] Payment URL raises tier 3 (test); bulk close >10 is tier 2 with preview (test).
- [ ] Extension missing → E_UNSUPPORTED with install instructions (test).
- [ ] README documents install, the host manifest location per browser, and manual checks.
- [ ] Lint, typecheck, full suite pass.

## Out of scope
Page actions inside the user's browser (DOM clicks/fills in the user's tabs): later task. Safari.
