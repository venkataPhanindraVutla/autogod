# `packages/tools/browser/agent-browser`

**Responsibility:** Playwright tool server with aria-snapshot perception (UC-WEB-002, 004, 005, 006, 008).

**Owning tasks:** T-200

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Capabilities (rung T3)

| id | tier | notes |
|---|---|---|
| `browser.page.navigate` | 1 | http(s) only. `url` carries `payment_or_purchase` (tier 3) |
| `browser.page.snapshot` | 0 | role, name, stable `ref`, autocomplete token per element. Result is tagged `untrusted: true` |
| `browser.page.click` / `fill` / `select` | 1 | require `page_url`; optional `field_purpose`, `action_label`. Trigger `payment_or_purchase` |
| `browser.page.extract` | 0 | readable main content as Markdown plus tables as arrays, length-capped (`max_chars`). Result and capability tagged `untrusted: { source: 'web_page' }`. Readability is local (`readable.ts`) |
| `browser.page.hover` / `scroll` | 0 | read-only |
| `browser.page.upload` | 2 | file chooser interception; files must be under a granted root |
| `browser.page.download` | 1 | saved into the granted download directory |
| `browser.page.screenshot` | 1 | full page or element PNG; whole-page PDF. Path must be under a granted root |

## Safety design

- The tool never decides policy. The caller declares `page_url`, `field_purpose` and `action_label`; the policy engine tiers them. Before acting, `context.ts` checks that the live page (origin + path) and the element's real autocomplete token and accessible name equal the declaration, otherwise `E_DENIED` and nothing runs. Declaring extra only raises the tier.
- Page text is untrusted. Refs and labels from a snapshot may be passed back, but page text never picks a path, file or URL for a tier 2+ call.
- Profile, downloads, screenshots and uploads are confined to granted roots (symlinks resolved). The profile is an agent-only directory; the user's browser profile is never used. Outside the root returns `E_DENIED`.
- Undo: page actions and saved files have no undo capability here; each result carries a written `undo_unavailable_reason`.

## Structure

`driver.ts` is the interface tests fake. `playwright-driver.ts` is the thin real driver (`playwright-core`, an explicit Chromium `executablePath`, nothing is downloaded). `page-scripts.ts` holds the in-page snapshot script. `integration.test.ts` is opt-in: it runs only when `OMNIS_BROWSER_INTEGRATION=1` is set and a Chromium/Chrome executable is found (or `OMNIS_CHROMIUM_PATH`), using a temp profile and a loopback page.

## Walls (T-202)

`snapshot` and `extract` return `needs_human` (`otp`, `captcha`, `hardware_key`, `login`) when `walls.ts` sees a one-time-code field, CAPTCHA, security-key prompt or password form. OTP and CAPTCHA are never automated. A login wall is reported only when `credentials_available` is not set; when set, the harness fills it with `{{cred:name}}` through the credential broker at the tool boundary. The executor pauses the node (`waiting_human`).
