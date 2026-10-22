# T-023 Phase 3 cleanup

| Field | Value |
|---|---|
| Phase | Phase 3 follow-up (before phase 4) |
| Depends on | B12 merged |
| Size | M (several small items) |

## Items
1. **Key in the Keychain:** `omnisd` reads the OpenAI key through the credential broker (`omnis.cred.openai`, T-108 helper backend); `OMNIS_MODEL_API_KEY` remains only as a dev override and is never logged. The shell's settings gain "Set API key" (writes via an IPC method that accepts the key once and never returns it).
2. **One confirmation with sources:** when a node needs both a tier confirmation and a taint hold, the first `task.needs_confirmation` carries the taint sources and one approval naming them releases both (no second prompt). Tests in executor and runtime.
3. **Read-back mismatch code:** tools that verify an action and see a different state return `E_PARTIAL` (media transport, image edit, convert). Update tests and READMEs.
4. **Recipes by id and across restarts:** `recipes.run(id, params)` for trigger targets; the task record stores the recipe id and version so a replay that fails after a daemon restart still marks the recipe stale.
5. **One Swift test helper:** move the five copies of the `swiftc()` wrapper into `packages/shared/src/testing/swift.ts` and import it everywhere (tools and harness may import shared).
6. **Launcher test flake:** "hides capabilities of a down server..." timed out under load; make it deterministic like T-019 did for the backoff test.
7. **Docs:** ARCHITECTURE.md §5 names `gpt-realtime-2.1` behind the `voice` alias and the base-voice-change rule; traceability rows for MED-*, CMP-001/003 and WEB-001/003 checked against code.

## Acceptance
- [ ] Each item has a named test or a documented check.
- [ ] Lint, typecheck, full suite green three consecutive runs.
