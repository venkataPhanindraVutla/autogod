# ADR-0008 — `publish_or_post` escalation trigger

**Status:** Accepted · **Date:** 2026-10-22

## Context
T-306 found that a bare "Publish" click on an upload page is tier 1. Publishing content to an audience (a video, a post, a listing, a public comment) is external and, in practice, irreversible: others see it before any undo. `payment_or_purchase` covers money only.

## Decision
Add `publish_or_post` to `ESCALATION_TRIGGERS`, raising to tier 3. It matches when a declared page action's label or the live element's accessible name is a publication verb (`publish`, `post`, `go live`, `make public`, `share publicly`, `submit for review` on a store or marketplace, `tweet`, `send to all`), or the declared `action_purpose` is `publish`. Like ADR-0004, the caller declares the page context and the tool re-checks the live element, so a clean declaration can raise the tier but never lower it. Draft-saving labels (`save draft`, `save`, `preview`, `schedule` with an explicit future time shown in the preview) do not match.

`browser.page.click` and `browser.page.fill` declare it. Composite tasks that end at a draft (UC-CMP-003) never contain a publish node, and a test proves a publish click would be tier 3.

## Consequences
Posting a comment or replying publicly on the web now always asks with a tier-3 confirmation (click or key, never voice). False positives (a "Post" button on an internal form) cost one confirmation, which is the safe direction.
