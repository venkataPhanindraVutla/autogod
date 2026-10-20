# ADR-0001 — v1 scope, platform and documented limits

**Status:** Accepted · **Date:** 2026-10-20 · **Owner:** Claude (architect)

## Context
The PRD asks for 100% coverage on macOS, Windows and Linux. Several items have no public OS API on macOS, and key management decides whether this is a script or a product.

## Decisions
1. **Platform:** macOS only for v1. Windows (T-400 to T-402) and Linux (T-410, T-411) follow in phase 4 using the same capability schema.
2. **Keys:** BYOK in v1. The user's OpenAI key lives in the macOS Keychain and is never written to files, logs, or the ledger. Managed ephemeral keys are phase 5 (T-500).
3. **Documented limits (not promised):**
   - Per-app audio on macOS (UC-SYS-005): `E_UNSUPPORTED`, except browser media and scriptable apps.
   - Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C.
   - Hotspot setup (UC-SYS-010): System Settings via GUI, grade C.
   - WhatsApp (UC-COM-004 path): GUI only, grade C. No personal-account API exists.
   - Digital signatures (UC-DOC-009): visual stamp only, labelled non-cryptographic.
4. **Acceptance:** PRD §12.1 is measured against the golden suites. Documented limits count as passing when they return `E_UNSUPPORTED` with the explanation above.

## Consequences
- Phase 1 is macOS-only, so the Swift helper (T-100) is the first native dependency.
- The traceability table marks limits explicitly, so the "100%" claim stays honest.

## Related
ARCHITECTURE.md §12, `docs/traceability.md`, ADR-0002.
