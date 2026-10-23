# Task board

Updated by Cursor when a PR merges (move Ready → In review → Done). Claude updates Blocked → Ready when dependencies merge.

| ID | Task | Phase | Depends on | Status |
|---|---|---|---|---|
| T-000 | [Monorepo scaffold](phase-0-foundations/T-000-monorepo-scaffold.md) | Phase 0 — Foundations | — | Done |
| T-001 | [capability-spec contract](phase-0-foundations/T-001-capability-spec-contract.md) | Phase 0 — Foundations | T-000 | Done |
| T-002 | [Tool-server kit](phase-0-foundations/T-002-tool-server-kit.md) | Phase 0 — Foundations | T-001 | Done |
| T-003 | [Harness daemon shell and IPC](phase-0-foundations/T-003-harness-daemon-shell-and-ipc.md) | Phase 0 — Foundations | T-000 | Done |
| T-004 | [ModelGateway](phase-0-foundations/T-004-modelgateway.md) | Phase 0 — Foundations | T-003 | Done |
| T-005 | [Policy engine](phase-0-foundations/T-005-policy-engine.md) | Phase 0 — Foundations | T-001 | Done |
| T-006 | [Audit ledger](phase-0-foundations/T-006-audit-ledger.md) | Phase 0 — Foundations | T-003 | Done |
| T-007 | [Task graph and durable executor](phase-0-foundations/T-007-task-graph-and-durable-executor.md) | Phase 0 — Foundations | T-001, T-005, T-006 | Done |
| T-008 | [Intent router and planner](phase-0-foundations/T-008-intent-router-and-planner.md) | Phase 0 — Foundations | T-004, T-007 | Done |
| T-009 | [Tool retriever](phase-0-foundations/T-009-tool-retriever.md) | Phase 0 — Foundations | T-001, T-004 | Done |
| T-010 | [Taint tracker](phase-0-foundations/T-010-taint-tracker.md) | Phase 0 — Foundations | T-005 | Done |
| T-011 | [Credential broker](phase-0-foundations/T-011-credential-broker.md) | Phase 0 — Foundations | T-002 | Done |
| T-012 | [Watchdog (Rust)](phase-0-foundations/T-012-watchdog-rust.md) | Phase 0 — Foundations | T-000 | Done |
| T-013 | [Stub tools and end-to-end demo](phase-0-foundations/T-013-stub-tools-and-end-to-end-demo.md) | Phase 0 — Foundations | T-002, T-003, T-004, T-005, T-006, T-007, T-008 | Done |
| T-014 | [Shell UI skeleton on mocks](phase-0-foundations/T-014-shell-ui-skeleton-on-mocks.md) | Phase 0 — Foundations | T-000 | Done |
| T-015 | [Evals skeleton](phase-0-foundations/T-015-evals-skeleton.md) | Phase 0 — Foundations | T-008 | Done |
| T-016 | [Taint in the execution path](phase-2-web-comms-docs/T-016-taint-in-the-execution-path.md) | Phase 2 — Web, comms, docs, GUI fallback | T-007, T-010, T-013 | Done |
| T-017 | [Tool server manifest and launcher](phase-2-web-comms-docs/T-017-tool-server-manifest-and-launcher.md) | Phase 2 — Web, comms, docs, GUI fallback | T-002, T-003, T-009, T-012 | Done |
| T-018 | [Capability id conformance](phase-2-web-comms-docs/T-018-capability-id-conformance.md) | Phase 2 — Web, comms, docs, GUI fallback | ADR-0005 amendment 1 | Done |
| T-019 | [Test suite stability](phase-2-web-comms-docs/T-019-test-suite-stability.md) | Phase 2 — Web, comms, docs, GUI fallback | B10 | Done |
| T-100 | [Swift helper scaffold and bridge](phase-1-macos-core/T-100-swift-helper-scaffold-and-bridge.md) | Phase 1 — macOS core | T-002 | Done |
| T-101 | [Native audio capabilities](phase-1-macos-core/T-101-native-audio-capabilities.md) | Phase 1 — macOS core | T-100 | Done |
| T-102 | [Native display capabilities](phase-1-macos-core/T-102-native-display-capabilities.md) | Phase 1 — macOS core | T-100 | Done |
| T-103 | [Native connectivity capabilities](phase-1-macos-core/T-103-native-connectivity-capabilities.md) | Phase 1 — macOS core | T-100 | Done |
| T-104 | [Native power and diagnostics](phase-1-macos-core/T-104-native-power-and-diagnostics.md) | Phase 1 — macOS core | T-100 | Done |
| T-105 | [Native apps and windows](phase-1-macos-core/T-105-native-apps-and-windows.md) | Phase 1 — macOS core | T-100 | Done |
| T-106 | [Live native helper wiring](phase-1-macos-core/T-106-live-native-helper-wiring.md) | Phase 1 — macOS core | T-100, T-101, T-102, T-103, T-104, T-105, T-130 | Done |
| T-107 | [Swift runtime consolidation and secure Wi-Fi join](phase-1-macos-core/T-107-swift-runtime-consolidation.md) | Phase 1 — macOS core | T-106, T-230 | Done |
| T-108 | [Keychain backend](phase-1-macos-core/T-108-keychain-backend.md) | Phase 1 — macOS core | T-011, T-107, T-210 | Done |
| T-127 | [PTY bridge without Python](phase-1-macos-core/T-127-pty-without-python.md) | Phase 1 — macOS core | T-120, T-107 | Done |
| T-110 | [Files search](phase-1-macos-core/T-110-files-search.md) | Phase 1 — macOS core | T-002 | Done |
| T-111 | [Files CRUD and rename](phase-1-macos-core/T-111-files-crud-and-rename.md) | Phase 1 — macOS core | T-002 | Done |
| T-112 | [Archive and conversion](phase-1-macos-core/T-112-archive-and-conversion.md) | Phase 1 — macOS core | T-002 | Done |
| T-113 | [Storage hogs, cleanup and dedupe](phase-1-macos-core/T-113-storage-hogs-cleanup-and-dedupe.md) | Phase 1 — macOS core | T-002 | Done |
| T-114 | [AV trim and audio replace](phase-1-macos-core/T-114-av-trim-and-audio-replace.md) | Phase 1 — macOS core | T-112, T-306 | Done |
| T-120 | [Dev shell executor and command policy](phase-1-macos-core/T-120-dev-shell-executor-and-command-policy.md) | Phase 1 — macOS core | T-005 | Done |
| T-121 | [Dev environment, runtimes and packages](phase-1-macos-core/T-121-dev-environment-runtimes-and-packages.md) | Phase 1 — macOS core | T-120 | Done |
| T-122 | [Git, gh and secret scan](phase-1-macos-core/T-122-git-gh-and-secret-scan.md) | Phase 1 — macOS core | T-120 | Done |
| T-123 | [Test parsers, ports and HTTP](phase-1-macos-core/T-123-test-parsers-ports-and-http.md) | Phase 1 — macOS core | T-120 | Done |
| T-124 | [Docker and cloud CLIs](phase-1-macos-core/T-124-docker-and-cloud-clis.md) | Phase 1 — macOS core | T-120 | Done |
| T-125 | [IDE, refactor and Codex worker](phase-1-macos-core/T-125-ide-refactor-and-codex-worker.md) | Phase 1 — macOS core | T-120 | Done |
| T-126 | [GitHub pull requests](phase-1-macos-core/T-126-github-pull-requests.md) | Phase 1 — macOS core | T-120, T-122 | Done |
| T-130 | [Utilities](phase-1-macos-core/T-130-utilities.md) | Phase 1 — macOS core | T-100 | Done |
| T-131 | [Specialist agents: System, Files, Dev](phase-1-macos-core/T-131-specialist-agents-system-files-dev.md) | Phase 1 — macOS core | T-008, T-009 | Done |
| T-132 | [Phase-1 golden suites and traceability](phase-1-macos-core/T-132-phase-1-golden-suites-and-traceability.md) | Phase 1 — macOS core | T-015 | Done |
| T-200 | [Agent browser](phase-2-web-comms-docs/T-200-agent-browser.md) | Phase 2 — Web, comms, docs, GUI fallback | T-002 | Done |
| T-201 | [Browser extension and native messaging](phase-2-web-comms-docs/T-201-browser-extension-and-native-messaging.md) | Phase 2 — Web, comms, docs, GUI fallback | T-200 | Done |
| T-202 | [Extraction and human takeover](phase-2-web-comms-docs/T-202-extraction-and-human-takeover.md) | Phase 2 — Web, comms, docs, GUI fallback | T-200, T-014 | Done |
| T-210 | [Connector gateway and OAuth](phase-2-web-comms-docs/T-210-connector-gateway-and-oauth.md) | Phase 2 — Web, comms, docs, GUI fallback | T-011 | Done |
| T-211 | [Email connectors](phase-2-web-comms-docs/T-211-email-connectors.md) | Phase 2 — Web, comms, docs, GUI fallback | T-210 | Done |
| T-212 | [Slack and Teams](phase-2-web-comms-docs/T-212-slack-and-teams.md) | Phase 2 — Web, comms, docs, GUI fallback | T-210 | Done |
| T-213 | [Meetings](phase-2-web-comms-docs/T-213-meetings.md) | Phase 2 — Web, comms, docs, GUI fallback | T-230 | Done |
| T-220 | [DOCX engine](phase-2-web-comms-docs/T-220-docx-engine.md) | Phase 2 — Web, comms, docs, GUI fallback | T-002 | Done |
| T-221 | [XLSX engine](phase-2-web-comms-docs/T-221-xlsx-engine.md) | Phase 2 — Web, comms, docs, GUI fallback | T-002 | Done |
| T-222 | [PDF engine](phase-2-web-comms-docs/T-222-pdf-engine.md) | Phase 2 — Web, comms, docs, GUI fallback | T-002 | Done |
| T-230 | [GUI automation](phase-2-web-comms-docs/T-230-gui-automation.md) | Phase 2 — Web, comms, docs, GUI fallback | T-100, T-004 | Done |
| T-231 | [Specialist agents: Browser, Comms, Docs](phase-2-web-comms-docs/T-231-specialist-agents-browser-comms-docs.md) | Phase 2 — Web, comms, docs, GUI fallback | T-131 | Done |
| T-232 | [Phase-2 evals and injection set](phase-2-web-comms-docs/T-232-phase-2-evals-and-injection-set.md) | Phase 2 — Web, comms, docs, GUI fallback | T-015 | Done |
| T-020 | [Task runtime and IPC task API](phase-3-voice-recipes/T-020-task-runtime-and-ipc-api.md) | Phase 3 — Voice, personas, media, recipes | T-003, T-007, T-008, T-016, T-017, T-202, T-231 | Done |
| T-022 | [Publish trigger](phase-3-voice-recipes/T-022-publish-trigger.md) | Phase 3 — Voice, personas, media, recipes | ADR-0008, T-200, T-306 | Done |
| T-023 | [Phase 3 cleanup](phase-3-voice-recipes/T-023-phase-3-cleanup.md) | Phase 3 — Voice, personas, media, recipes | B12 | Done |
| T-024 | [Grant envelope, reserved keys, tier probe, per-call idempotency](phase-0-foundations/T-024-grant-envelope-and-idempotency.md) | Safety fix (ADR-0011) | ADR-0011 | Done |
| T-025 | [Tools read the grant; parity](phase-0-foundations/T-025-tools-read-grant-and-parity.md) | Safety fix (ADR-0011) | T-024 | Done (Linux golden run pending) |
| T-026 | [Gateway embeddings transport](phase-0-foundations/T-026-gateway-embeddings-transport.md) | Live-run fix | T-004, T-009 | Done |
| T-027 | [Responses request and reply adapter](phase-0-foundations/T-027-responses-request-adapter.md) | Live-run fix | T-004, T-026 | Done |
| T-028 | [Dictate voice mode](phase-3-voice-recipes/T-028-dictate-voice-mode.md) | Owner request | T-307, T-308, T-305 | Done |
| T-029 | [Postconditions on returned fields](phase-0-foundations/T-029-postcondition-fields.md) | Live-run fix | T-007, T-008 | Done |
| T-030 | [Daemon lifecycle](phase-0-foundations/T-030-daemon-lifecycle.md) | Live-run fix | T-003, T-305 | Done |
| T-031 | [Answer the user when a task finishes](phase-0-foundations/T-031-task-answer.md) | Live-run gap | T-007, T-305, T-027 | Done |
| T-300 | [Media tools](phase-3-voice-recipes/T-300-media-tools.md) | Phase 3 — Voice, personas, media, recipes | T-100 | Done |
| T-301 | [Voice front-of-house](phase-3-voice-recipes/T-301-voice-front-of-house.md) | Phase 3 — Voice, personas, media, recipes | T-003, T-014 | Done |
| T-302 | [Voice personas](phase-3-voice-recipes/T-302-voice-personas.md) | Phase 3 — Voice, personas, media, recipes | T-301 | Done |
| T-303 | [Recipes](phase-3-voice-recipes/T-303-recipes.md) | Phase 3 — Voice, personas, media, recipes | T-007 | Done |
| T-304 | [Event bus and proactive triggers](phase-3-voice-recipes/T-304-event-bus-and-proactive-triggers.md) | Phase 3 — Voice, personas, media, recipes | T-303 | Done |
| T-305 | [Tauri shell host and live UI](phase-3-voice-recipes/T-305-shell-wired-to-real-ipc.md) | Phase 3 — Voice, personas, media, recipes | T-003, T-014 | Done |
| T-306 | [Composite evals and voice rules](phase-3-voice-recipes/T-306-composite-evals-and-voice-rules.md) | Phase 3 — Voice, personas, media, recipes | T-015 | Done |
| T-307 | [Voice I/O engine](phase-3-voice-recipes/T-307-voice-io-engine.md) | Phase 3 — Voice, personas, media, recipes | ADR-0009, T-300, T-302 | Done |
| T-308 | [Local voice front-of-house](phase-3-voice-recipes/T-308-local-voice-front-of-house.md) | Phase 3 — Voice, personas, media, recipes | ADR-0009, T-301, T-302, T-305 | Done |
| T-309 | [No content in gateway logs for voice](phase-3-voice-recipes/T-309-gateway-no-content-recording.md) | Phase 3 — Voice, personas, media, recipes | T-004, T-308 | Done |
| T-400 | [Windows helper (Rust)](phase-4-windows-linux/T-400-windows-helper-scaffold-and-system-capabilities.md) | Phase 4 — Windows and Linux | T-410 | Done |
| T-401 | [Windows tool adapters (files and dev)](phase-4-windows-linux/T-401-windows-files-and-dev-parity.md) | Phase 4 — Windows and Linux | T-400, T-405, T-411 | Done |
| T-402 | [Windows browser, comms and docs](phase-4-windows-linux/T-402-windows-browser-comms-and-docs-parity.md) | Phase 4 — Windows and Linux | T-400, T-405, T-411 | Done |
| T-403 | [TypeScript platform layer, IPC token, portable paths](phase-4-windows-linux/T-403-ts-platform-layer.md) | Phase 4 — Windows and Linux | ADR-0010 | Done |
| T-404 | [Rust host portability](phase-4-windows-linux/T-404-rust-host-portability.md) | Phase 4 — Windows and Linux | ADR-0010 | Done |
| T-405 | [native-os server cross-platform wiring](phase-4-windows-linux/T-405-native-os-server-wiring.md) | Phase 4 — Windows and Linux | T-403, T-410 | Done |
| T-406 | [Phase-4 evals and gate-4 report](phase-4-windows-linux/T-406-phase-4-evals-and-gate.md) | Phase 4 — Windows and Linux | T-405, T-411, T-400, T-401, T-402 | Done (gate 4 draft; live Windows/Linux desktop pending) |
| T-410 | [Rust helper workspace and Linux helper](phase-4-windows-linux/T-410-linux-helper-and-system-capabilities.md) | Phase 4 — Windows and Linux | ADR-0010 | Done |
| T-411 | [Linux tool adapters](phase-4-windows-linux/T-411-linux-parity.md) | Phase 4 — Windows and Linux | T-403, T-405 | Done |
| T-420 | [Cross-platform local voice](phase-4-windows-linux/T-420-cross-platform-local-voice.md) | Phase 4 — Windows and Linux | T-400, T-410, ADR-0009 | Done |
| T-500 | [Ephemeral-key backend](phase-5-product/T-500-ephemeral-key-backend.md) | Phase 5 — Product | — | Ready |
| T-501 | [Onboarding and permissions flow](phase-5-product/T-501-onboarding-and-permissions-flow.md) | Phase 5 — Product | T-305, T-308 | Done |
| T-502 | [Signing, notarization and updates](phase-5-product/T-502-signing-notarization-and-updates.md) | Phase 5 — Product | — | Ready |
| T-503 | [Diagnostics and ledger viewer](phase-5-product/T-503-diagnostics-and-ledger-viewer.md) | Phase 5 — Product | T-006 | Done |
| T-504 | [Accessibility and settings polish](phase-5-product/T-504-accessibility-and-settings-polish.md) | Phase 5 — Product | T-501, T-503, T-308 | Done |

**Gates:** Gate 0 → 1 → 2 → 3 → 4 → 5 are sequential. Tasks inside a phase may run in parallel when their dependencies allow.

**Gate 1: PASSED** on 2026-10-21 — evidence in `reports/gate-1.md`.

**Gate 2: PASSED** on 2026-10-22 — evidence in `reports/gate-2.md`.

**Gate 3: automated criteria met** on 2026-10-22 — live voice sign-off pending (manual, needs the OpenAI key); evidence and steps in `reports/gate-3.md`.
