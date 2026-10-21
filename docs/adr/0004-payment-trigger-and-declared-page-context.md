# ADR-0004 — Payment escalation and declared page context

**Status:** Accepted · **Date:** 2026-10-21 · **Owner:** Claude (architect)

## Context
ARCHITECTURE §7.3 requires payment and purchase pages to be tier 3, but the contract had no trigger for it, and a browser tool deciding that a page is a checkout would be the tool deciding policy.

## Decision
1. New escalation trigger `payment_or_purchase` (raise to tier 3) in `capability-spec`.
2. The policy engine matches it deterministically from arguments: `url`/`page_url` (host labels and path tokens; strong markers prefix-matched; known payment-processor hosts), `field_purpose` (HTML autocomplete payment tokens), `action_label` (buy, pay, place order, …). Query strings and fragments are ignored.
3. Browser ref actions must declare `page_url` and the element's `field_purpose`/`action_label` taken from the latest snapshot. At execution the tool verifies the live page and element match the declaration; any mismatch is `E_DENIED` and nothing runs (also in dry run). This prevents under-declaring without the tool deciding policy.
4. Page-derived values may raise a tier, never lower it.

## Consequences
False positives (e.g. `docs.stripe.com`, "Pay attention") cost one confirmation; misses cost money. The planner must pass snapshot names on every ref action.
