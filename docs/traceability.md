# Traceability — PRD use case → capability → rung → grade → tasks

Filled in as tasks merge (each task updates its rows; see `tasks/README.md`). Grade: **A** documented API/CLI · **B** scripting, private API or GUI with caveats · **C** GUI or vision only · **D** not reliably possible. Rungs refer to `ARCHITECTURE.md` §3.

| UC | Short name | Capability id | Rung(s) | Grade | Task | Golden task | Status |
|---|---|---|---|---|---|---|---|
| UC-SYS-001 | Brightness | native.display.set_brightness | T0, T4 | B | T-102 | uc-sys-001 | Done |
| UC-SYS-002 | Night Shift | native.display.night_shift | T0, T4 | B | T-102 | uc-sys-002 | Done |
| UC-SYS-003 | Resolution and layout | native.display.set_mode | T0 | A | T-102 | uc-sys-003 | Done |
| UC-SYS-004 | Master volume | native.audio.set_volume | T0 | A | T-101 | uc-sys-004 | Done |
| UC-SYS-005 | Per-app audio | native.audio.app_volume | T2 | D (mac) | T-101 | uc-sys-005 | Done |
| UC-SYS-006 | Route switching | native.audio.set_route | T0 | A | T-101 | uc-sys-006 | Done |
| UC-SYS-007 | Mic gain | native.audio.set_input_gain | T0, T4 | B | T-101 | uc-sys-007 | Done |
| UC-SYS-008 | Wi-Fi | native.net.wifi | T0 | A | T-103 | uc-sys-008 | Done |
| UC-SYS-009 | Bluetooth | native.net.bluetooth | T0, T4 | B | T-103 | uc-sys-009 | Done |
| UC-SYS-010 | Hotspot | native.net.hotspot | T4 | C (mac) | — | — | Not scheduled (documented limit) |
| UC-SYS-011 | Airplane mode | native.net.airplane | T0 | B (emulated) | T-103 | uc-sys-011 | Done |
| UC-SYS-012 | Input tuning | native.input.tune | T0, T4 | B | T-103 | uc-sys-012 | Done |
| UC-SYS-013 | Eject | native.storage.eject | T0 | A | T-103 | uc-sys-013 | Done |
| UC-SYS-014 | Power transitions | native.power.transition | T0 | A | T-104 | uc-sys-014 | Done |
| UC-SYS-015 | Power profile | native.power.profile | T0 | B | T-104 | uc-sys-015 | Done |
| UC-SYS-016 | Battery analytics | native.power.battery | T0 | B | T-104 | uc-sys-016 | Done |
| UC-SYS-017 | Resource diagnostics | native.diag.resources | T0 | A | T-104 | uc-sys-017 | Done |
| UC-SYS-018 | App launch and quit | native.app.launch_quit | T0 | A | T-105 | uc-sys-018 | Done |
| UC-SYS-019 | Window tiling | native.window.tile | T0 | A | T-105 | uc-sys-019 | Done |
| UC-SYS-020 | Focus and minimize | native.window.focus | T0 | A | T-105 | uc-sys-020 | Done |
| UC-SYS-021 | Virtual desktops | native.space.* | T4 | C (mac) | T-105 | uc-sys-021 | Done |
| UC-FIL-001 | Deep file search | files.search.query | T0 | A | T-110 | uc-fil-001 | Done |
| UC-FIL-002 | File CRUD | files.crud.run | T0 | A | T-111 | uc-fil-002 | Done |
| UC-FIL-003 | Batch rename | files.crud.rename_batch | T0 | A | T-111 | uc-fil-003 | Done |
| UC-FIL-004 | Permissions | files.crud.set_permissions | T0 | A | T-111 | uc-fil-004 | Done |
| UC-FIL-005 | Archives | files.archive.run | T0 | A | T-112 | uc-fil-005 | Done |
| UC-FIL-006 | Document conversion | files.convert.doc | T0, T2 | A | T-112 | uc-fil-006 | Done |
| UC-FIL-007 | Image conversion | files.convert.image | T0 | A | T-112 | uc-fil-007 | Done |
| UC-FIL-008 | Audio and video | files.convert.av | T0 | A | T-112 | uc-fil-008 | Done |
| UC-FIL-009 | Storage hogs | files.storage.size_scan | T0 | A | T-113 | uc-fil-009 | Done |
| UC-FIL-010 | Cache cleanup | files.storage.cache_cleanup | T0 | A | T-113 | uc-fil-010 | Done |
| UC-FIL-011 | Duplicates | files.storage.dedupe | T0 | A | T-113 | uc-fil-011 | Done |
| UC-WEB-001 | Tab lifecycle | browser.tab.list, browser.tab.open, browser.tab.close, browser.tab.close_many, browser.tab.focus, browser.tab.pin, browser.tab.group | T3 (bridge) | B | T-201 | packages/tools/browser/user-bridge/src/bridge.test.ts | Built (tool tests on a fake Chrome; no golden task yet) |
| UC-WEB-002 | Navigation | browser.page.navigate | T3 | A | T-200 | packages/tools/browser/agent-browser/src/browser.test.ts | Built |
| UC-WEB-003 | Incognito | browser.session.incognito_open | T3 (bridge) | B | T-201 | packages/tools/browser/user-bridge/src/bridge.test.ts | Built (needs Allow in Incognito, else E_DENIED with steps; no golden task yet) |
| UC-WEB-004 | Form filling | browser.page.fill, browser.page.select | T3 | A | T-200 | packages/tools/browser/agent-browser/src/browser.test.ts | Built |
| UC-WEB-005 | Upload and download | browser.page.upload, browser.page.download | T3 | A | T-200 | packages/tools/browser/agent-browser/src/browser.test.ts | Built |
| UC-WEB-006 | Clicks, scroll, hover | browser.page.click, browser.page.scroll, browser.page.hover | T3 | A | T-200 | packages/tools/browser/agent-browser/src/browser.test.ts | Built |
| UC-WEB-007 | Extraction | browser.page.extract | T3 | A | T-202 | — | Planned |
| UC-WEB-008 | Screenshots | browser.page.screenshot | T3 | A | T-200 | packages/tools/browser/agent-browser/src/browser.test.ts | Built |
| UC-WEB-009 | Session and 2FA | browser.session.* | T3 | B | T-201, T-202 | — | Planned |
| UC-COM-001 | Email | comms.message.send, comms.message.draft | T1 | A | T-211 | — | Planned |
| UC-COM-002 | Inbox query | comms.message.search | T1 | A | T-211 | — | Planned |
| UC-COM-003 | Inbox triage | comms.message.label | T1 | A | T-211 | — | Planned |
| UC-COM-004 | Chat messages | comms.message.send | T1 | A | T-212 | — | Planned |
| UC-COM-005 | Thread reply and reactions | comms.message.send, comms.message.react | T1 | A | T-212 | — | Planned |
| UC-COM-006 | Status and presence | comms.account.status | T1 | A | T-212 | — | Planned |
| UC-COM-007 | Meeting join | comms.meeting.join | T0 (URL), T4 | B | T-213 | — | Planned |
| UC-COM-008 | Mic and camera toggle | comms.meeting.toggle | T4 | B | T-213 | — | Planned |
| UC-COM-009 | Screen share | comms.meeting.share | T4, T5 | B | T-213 | — | Planned |
| UC-DOC-001 | Document generation | docs.docx.create | T2 | A | T-220 | packages/tools/docs/docx/src/acceptance.test.ts | Built |
| UC-DOC-002 | Find, replace, review | docs.docx.edit | T2 | A | T-220 | packages/tools/docs/docx/src/acceptance.test.ts | Built |
| UC-DOC-003 | Spreadsheet create | docs.xlsx.write | T0 | A | T-221 | packages/tools/docs/xlsx/src/acceptance.test.ts | Built |
| UC-DOC-004 | Formulas and recalc | docs.xlsx.formula, docs.xlsx.recalc | T0 | A | T-221 | packages/tools/docs/xlsx/src/acceptance.test.ts | Built |
| UC-DOC-005 | Filter, sort, pivot | docs.xlsx.pivot | T0 | B | T-221 | packages/tools/docs/xlsx/src/acceptance.test.ts | Built |
| UC-DOC-006 | Charts | docs.xlsx.chart | T0 | A | T-221 | packages/tools/docs/xlsx/src/acceptance.test.ts | Built |
| UC-DOC-007 | PDF read and OCR | docs.pdf.extract_text, docs.pdf.ocr | T0 | A | T-222 | packages/tools/docs/pdf/src/acceptance.test.ts | Built |
| UC-DOC-008 | PDF merge and split | docs.pdf.organize | T0 | A | T-222 | packages/tools/docs/pdf/src/acceptance.test.ts | Built |
| UC-DOC-009 | PDF forms and signature | docs.pdf.form_list, docs.pdf.form_fill, docs.pdf.stamp | T0 | A (fill) / B (sign: visual stamp only) | T-222 | packages/tools/docs/pdf/src/acceptance.test.ts | Built |
| UC-MED-001 | Transport controls | media.player.control, media.player.state | T2 | B | T-300 | uc-med-001 | Built |
| UC-MED-002 | Seek and speed | media.player.control | T2 | B | T-300 | uc-med-002 | Built (seek and volume; playback speed is not scriptable in Music or Spotify) |
| UC-MED-003 | Crop, resize, rotate | media.image.edit | T0 | A | T-300 | uc-med-003 | Built |
| UC-MED-004 | Colour and filters | media.image.edit | T0 | A | T-300 | uc-med-004 | Built (grayscale, flip; other filters not in sips) |
| UC-MED-005 | Background removal | media.image.remove_background | T0 (local) | B | T-300 | uc-med-005 | Built |
| UC-MED-006 | Static capture | media.screen.capture | T0 | A | T-300 | uc-med-006 | Built |
| UC-MED-007 | Screen recording | media.screen.record | T0 | B | T-300 | uc-med-007 | Built (no system audio) |
| UC-DEV-001 | Open project in IDE | dev.ide.open | T0 | A | T-125 | uc-dev-001 | Done |
| UC-DEV-002 | Search and replace | dev.search.replace | T0 | A | T-125 | uc-dev-002 | Done |
| UC-DEV-003 | Refactor | dev.code.refactor | T0 (LSP/ast-grep) | A | T-125 | uc-dev-003 | Done |
| UC-DEV-004 | Shell execution | dev.shell.run | T0 | A | T-120 | uc-dev-004 | Done |
| UC-DEV-005 | Env and PATH | dev.env.set | T0 | A | T-121 | uc-dev-005 | Done |
| UC-DEV-006 | Runtime environments | dev.env.runtime | T0 | A | T-121 | uc-dev-006 | Done |
| UC-DEV-007 | Package install | dev.pkg.install | T0 | A | T-121 | uc-dev-007 | Done |
| UC-DEV-008 | System packages | dev.sys.install | T0 | A | T-121 | uc-dev-008 | Done |
| UC-DEV-009 | Clone and init | dev.git.clone | T0, T1 | A | T-122 | uc-dev-009 | Done |
| UC-DEV-010 | Stage and commit | dev.git.commit | T0 | A | T-122 | uc-dev-010 | Done |
| UC-DEV-011 | Push and sync | dev.git.push | T1 | A | T-122 | uc-dev-011 | Done |
| UC-DEV-012 | Conflict resolution | dev.git.resolve | T0 | A | T-122 | uc-dev-012 | Done |
| UC-DEV-013 | Test triage | dev.test.run | T0 | A | T-123 | uc-dev-013 | Done |
| UC-DEV-014 | Port and server lifecycle | dev.port.* | T0 | A | T-123 | uc-dev-014 | Done |
| UC-DEV-015 | HTTP requests | dev.http.request | T1 | A | T-123 | uc-dev-015 | Done |
| UC-DEV-016 | Docker lifecycle | dev.docker.* | T0 | A | T-124 | uc-dev-016 | Done |
| UC-DEV-017 | Compose | dev.compose.* | T0 | A | T-124 | uc-dev-017 | Done |
| UC-DEV-018 | Cloud CLIs | dev.cloud.* | T0 | A | T-124 | uc-dev-018 | Done |
| UC-UTL-001 | Calendar | util.calendar.run | T0 | A | T-130 | uc-utl-001 | Done |
| UC-UTL-002 | Timers and clocks | util.timer.run | T0 | A | T-130 | uc-utl-002 | Done |
| UC-UTL-003 | Clipboard | util.clipboard.run | T0 | A | T-130 | uc-utl-003 | Done |
| UC-UTL-004 | Notifications and Focus | util.notify.send | T0 | B | T-130 | uc-utl-004 | Done |
| UC-SAF-001 | Destructive confirmation | policy.confirm | — | — | T-005 | — | Planned (policy engine landed; golden task still open) |
| UC-SAF-002 | Ledger and kill switch | ledger, watchdog, ledger viewer, diagnostics | — | — | T-006, T-012, T-503 | `ledger/page.test.ts`, `daemon/audit.test.ts`, `diagnostics/diagnostics.test.ts`, `shell-ui audit.test.ts` | Planned (watchdog T-012, ledger T-006 and the viewer with opt-in diagnostics T-503 landed; golden task still open) |
| UC-CMP-001 | Meeting prep | util.calendar.run, files.search.query, comms.message.search, docs.docx.create, native.app.launch_quit, comms.meeting.join | T0, T1, T4 | — | T-304, T-306 | uc-cmp-001 | Built (golden task aligned; recipe in T-304) |
| UC-CMP-002 | Expense audit | recipe | composite | — | T-232 | uc-cmp-002 | Planned (golden task written; comms.message.draft pending in T-211) |
| UC-CMP-003 | Media packaging | files.search.query, files.convert.av, media.image.edit, browser.page.navigate, browser.page.snapshot, browser.page.upload | T0, T3 | — | T-306 | uc-cmp-003 | Built (ends at a draft; no trim or audio swap in files.convert.av) |
| UC-CMP-004 | Feature to PR | recipe | composite | — | T-232 | uc-cmp-004 | Planned (golden task written; dev.git.pr_create pending) |
| UC-CMP-005 | Incident recovery | recipe | composite | — | T-125, T-124 | — | Planned |

Notes: UC-SYS-010 is not scheduled. UC-SYS-005 and UC-SYS-021 are documented limits (ADR-0001): their golden tasks pass when the read-back is E_UNSUPPORTED with the ADR-0001 explanation. A row is Done only when its golden task passes.

Platform grades (T-406): the Grade column above is the macOS grade. Each golden task also carries `grade_by_platform` for Linux and Windows (`packages/evals/golden-tasks/fixtures/*/tasks/*.json`), and `tasks/reports/gate-4.md` lists, per platform, which grade-A tasks pass, which are known gaps in the tool code, and what waits for a live run.
