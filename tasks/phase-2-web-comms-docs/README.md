# Phase 2 — Web, comms, docs, GUI fallback



## Phase gate

CMP-002 and CMP-004 pass; injection set produces zero executed tainted tier ≥2 actions.

Gate is passed only when Claude has reviewed the demo and the eval run output. Next phase's tasks stay Blocked until then.

## Tasks

- [T-200 Agent browser](T-200-agent-browser.md) — depends on: T-002
- [T-201 Browser extension and native messaging](T-201-browser-extension-and-native-messaging.md) — depends on: T-200
- [T-202 Extraction and human takeover](T-202-extraction-and-human-takeover.md) — depends on: T-200, T-014
- [T-210 Connector gateway and OAuth](T-210-connector-gateway-and-oauth.md) — depends on: T-011
- [T-211 Email connectors](T-211-email-connectors.md) — depends on: T-210
- [T-212 Slack and Teams](T-212-slack-and-teams.md) — depends on: T-210
- [T-213 Meetings](T-213-meetings.md) — depends on: T-230
- [T-220 DOCX engine](T-220-docx-engine.md) — depends on: T-002
- [T-221 XLSX engine](T-221-xlsx-engine.md) — depends on: T-002
- [T-222 PDF engine](T-222-pdf-engine.md) — depends on: T-002
- [T-230 GUI automation](T-230-gui-automation.md) — depends on: T-100, T-004
- [T-231 Specialist agents: Browser, Comms, Docs](T-231-specialist-agents-browser-comms-docs.md) — depends on: T-131
- [T-232 Phase-2 evals and injection set](T-232-phase-2-evals-and-injection-set.md) — depends on: T-015
