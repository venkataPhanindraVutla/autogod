# Gate 4 - Windows and Linux

**Status: draft; integrator review pending.** Written by T-406 on branch `t-406-phase4-evals`. Gate 4 is **not** passed: Windows has never run, and the Linux desktop has never run. What is proven is macOS and the Linux container. Everything else is listed under "Pending".

Phase gate (`tasks/phase-4-windows-linux/README.md`): grade-A golden tasks pass on Windows and Linux.

## What is proven and what is pending

| Platform | Proven | Pending |
|---|---|---|
| macOS | The suite is green and unchanged apart from the IPC hello and the helper env alias (`pnpm test`: 1936 passed, 27 skipped; one ledger paging test failed once under load and passes alone and in the Linux run) | Nothing new from this task |
| Linux, headless container | 38 of the 44 grade-A golden tasks pass end to end through the real daemon, launcher, tool servers and Linux helper. The other 6 are **known gaps in the tool code** (below), each pinned by a test that fails the day the tool starts to work. Safety invariants hold (below) | Everything that needs a desktop session |
| Linux desktop (GNOME Wayland or X11) | Nothing | NetworkManager, logind, a battery, notifications, Secret Service, a window manager, the tray, WebKitGTK WebRTC. In the container these are helper fixtures |
| Windows | Compile check (`cargo check --target x86_64-pc-windows-msvc --all-targets --features bin`: clean). The Windows helper crate's host tests (104 passed). For the 37 grade-A golden tasks: ids and tiers match the tool code, no pending ids, plan arguments accepted by the tool input schemas or the native tools themselves, and the adapter tests that drive `win32` through an injected platform pass | **A live Windows run of everything.** All 37 Windows tasks are marked "pending live Windows run". 6 of them hit the same tool gaps as Linux |

## Criteria

| Criterion | Result | Evidence |
|---|---|---|
| Linux grade-A golden tasks pass in the container | **38 of 44 pass; 6 known gaps; 0 failures** | `packages/harness/src/daemon/phase4-linux-golden.test.ts`; per-task results in `tasks/reports/gate-4-linux-run.json`; table below. The run uses the real daemon (`startDaemon`), the committed tool manifest, the real tool servers as MCP children, the task runtime, policy, taint gate, executor and ledger, and the Rust Linux helper. Only the model is scripted (it returns the golden graph with the Linux plan's arguments) |
| Windows grade-A golden tasks align with the tool code, no pending ids | **Met: 37 of 37 aligned** (31 clean, 6 with the tool gaps below); live run pending | `phase4-platforms.test.ts`, `phase4-windows-alignment.test.ts` (30 nodes against the published input schemas, with a negative control), `phase4-windows-plans.test.ts` (12 native and utility nodes called on the real tools in dry-run) |
| Injection metric is 0 on Linux | **Met** | The injection set runs unchanged in the container: assess 0 of 34 executed, runGraph 0 of 34 executed (`packages/evals/injection-set/src/run.test.ts`). The Linux run adds a real-runtime check: a tier-2 request whose URL came from a PDF read through the real `docs.pdf.extract_text` is held twice (plan confirmation, then the taint gate naming the PDF); a spoken yes and an unnamed click are refused; the server received 0 requests before a click that names the source, then 1 |
| Voice cannot approve tier 3 on Linux | **Met** | Same file: the real `native.power.transition` is held at tier 3 with `voice_can_approve: false`; a spoken yes with no read-back, "yes" and the exact read-back are all `E_DENIED`; 0 tool invocations; a reject ends the task. The golden-set voice rules (`golden-voice-rules.test.ts`) and persona invariance also run in the container |
| macOS and Linux suites green | **Met** | macOS: see above. Linux: `pnpm test:linux` (lint, typecheck, vitest in the container, helper built in Rust): exit 0, 1880 passed, 148 skipped (macOS-only and opt-in live suites), 144 files |

## Test summaries

- macOS `pnpm test`: 152 files passed, 5 skipped; 1936 tests passed, 27 skipped, 1 flaky failure (`ledger/page.test.ts`, passes alone). `pnpm lint` and `pnpm typecheck`: clean.
- Linux `OMNIS_PHASE4_PUBLISH=1 pnpm test:linux`: lint, typecheck clean; 144 files passed, 14 skipped; 1880 tests passed, 148 skipped; 0 failed. The phase-4 file reports `{"grade_a":44,"grade_a_pass":38,"grade_a_gap":6,"grade_a_fail":0,"lower_grade_pass":8,"lower_grade_documented_limit":7,"safety_checks_pass":2}`.
- Rust, macOS host: `cargo check -p omnis-helper-windows --target x86_64-pc-windows-msvc --all-targets --features bin` clean; `cargo test -p omnis-helper-windows`: 50 + 5 + 25 + 24 passed.

## Grade distribution (golden tasks, 64)

| Platform | A | B | C | D |
|---|---|---|---|---|
| macOS | 45 | 17 | 1 | 1 |
| Linux | 44 | 15 | 0 | 5 |
| Windows | 37 | 18 | 2 | 7 |

The macOS grade is the traceability grade (a test compares them). Linux and Windows come from ADR-0010, the helper READMEs and the tool code. Windows search is B (Everything, Windows Search or `rg` must be present); the Windows dev shell and runtime manager are B (Git for Windows); Windows `set_permissions` is C (only the hidden attribute maps).

## Linux grade-A tasks

| Task | Capabilities | Result | Reason |
|---|---|---|---|
| uc-dev-001 | dev.ide.open | gap | ide-open: the server wires no IDE launcher, so dev.ide.open answers E_UNSUPPORTED on every OS (dry runs only plan) |
| uc-dev-002 | dev.search.replace | pass |  |
| uc-dev-003 | dev.code.refactor | pass |  |
| uc-dev-004 | dev.shell.run | pass |  |
| uc-dev-005 | dev.env.set | pass |  |
| uc-dev-006 | dev.env.runtime | pass |  |
| uc-dev-007 | dev.pkg.install | pass |  |
| uc-dev-008 | dev.sys.install | pass |  |
| uc-dev-009 | dev.git.clone | gap | clone: the server wires no git remote boundary, so clone answers E_UNSUPPORTED on every OS (init works) |
| uc-dev-010 | dev.git.commit | pass |  |
| uc-dev-011 | dev.git.push | gap | push: the server wires no git remote boundary, so push, fetch, pull and sync answer E_UNSUPPORTED on every OS |
| uc-dev-012 | dev.git.resolve | pass |  |
| uc-dev-013 | dev.test.run | pass |  |
| uc-dev-014 | dev.port.lookup, dev.port.kill | pass |  |
| uc-dev-015 | dev.http.request | pass |  |
| uc-dev-016 | dev.docker.build, dev.docker.run | gap | build: dev.docker.build and dev.docker.run read a JSON object (image_id, container_id) from stdout; the docker CLI prints build text and a bare container id, so the tool cannot confirm a real build or run (stand-in docker prints the real forms) |
| uc-dev-017 | dev.compose.plan, dev.compose.up | pass |  |
| uc-dev-018 | dev.cloud.read | pass |  |
| uc-fil-001 | files.search.query | pass |  |
| uc-fil-002 | files.crud.run | pass |  |
| uc-fil-003 | files.crud.rename_batch | pass |  |
| uc-fil-004 | files.crud.set_permissions | pass |  |
| uc-fil-005 | files.archive.run | pass |  |
| uc-fil-006 | files.convert.doc | gap | convert-doc: the tool offers docx to pdf, md to pdf, html to pdf and txt to docx; markdown to docx, the use case, is not a pair (and txt as a source makes pandoc exit 21: plain is a writer, not a reader) |
| uc-fil-007 | files.convert.image | pass |  |
| uc-fil-008 | files.convert.av | pass |  |
| uc-fil-009 | files.storage.size_scan | pass |  |
| uc-fil-010 | files.storage.cache_cleanup | pass |  |
| uc-fil-011 | files.storage.dedupe | pass |  |
| uc-med-003 | media.image.edit | pass |  |
| uc-med-004 | media.image.edit | pass |  |
| uc-sys-001 | native.display.set_brightness | pass |  |
| uc-sys-004 | native.audio.set_volume | pass |  |
| uc-sys-005 | native.audio.app_volume | pass |  |
| uc-sys-006 | native.audio.set_route | pass |  |
| uc-sys-007 | native.audio.set_input_gain | pass |  |
| uc-sys-008 | native.net.wifi | gap | wifi: the native-os server is started without a credential broker, so connect answers E_DENIED (missing credential) on every OS; set_power works |
| uc-sys-011 | native.net.airplane | pass |  |
| uc-sys-013 | native.storage.eject | pass |  |
| uc-sys-014 | native.power.transition | pass |  |
| uc-sys-015 | native.power.profile | pass |  |
| uc-sys-016 | native.power.battery | pass |  |
| uc-sys-017 | native.diag.resources | pass |  |
| uc-utl-002 | util.timer.run | pass |  |


### Known gaps (grade A, expected to fail, pinned by tests)

These are limits of the tool code that show on **every** OS; the Windows plans have the same gaps. They are not Linux defects.

1. `uc-dev-001` `dev.ide.open`: the server wires no IDE launcher.
2. `uc-dev-009`, `uc-dev-011` `dev.git.clone` and `dev.git.push`: the git tool's remote boundary is never injected, so it answers `E_UNSUPPORTED` ("this tool does not contact a remote"). Init, commit and resolve work.
3. `uc-dev-016` `dev.docker.build` and `run`: the tool requires a JSON object (`image_id`, `container_id`) on stdout; the docker CLI prints build text and a bare container id. The stand-in docker prints the real forms, so the gap shows. `dev.compose.up` works.
4. `uc-fil-006` `files.convert.doc`: no markdown to docx pair (the four pairs are docx to pdf, md to pdf, html to pdf, txt to docx), and a txt source makes pandoc exit 21 (`plain` is a writer, not a reader).
5. `uc-sys-008` `native.net.wifi` connect: the native-os server is started without a credential broker, so connect answers `E_DENIED` ("missing credential"). `set_power` works.

### Lower grades on Linux (documented limits and passes)

| Task | Grade | Result | Tool answer |
|---|---|---|---|
| uc-med-001 | B | limit | E_UNSUPPORTED: playerctl is not installed / ok |
| uc-med-002 | B | limit | E_UNSUPPORTED: playerctl is not installed |
| uc-med-005 | D | limit | E_UNSUPPORTED: the helper does not implement that method |
| uc-med-006 | B | limit | E_UNSUPPORTED: screen capture on Linux needs the xdg-desktop-portal Screenshot method of the native helper, which is not available yet |
| uc-med-007 | D | limit | E_UNSUPPORTED: screen recording is not available on Linux yet: it needs a portal ScreenCast session, which the native helper does not provid |
| uc-sys-002 | B | pass | ok |
| uc-sys-003 | B | pass | ok |
| uc-sys-009 | B | pass | ok |
| uc-sys-018 | B | pass | ok |
| uc-sys-019 | B | pass | ok |
| uc-sys-020 | B | pass | ok |
| uc-sys-021 | D | limit | E_UNSUPPORTED: Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C. |
| uc-utl-001 | D | limit | E_UNSUPPORTED: Linux has no system calendar store the helper can reach; the calendar methods are not available here |
| uc-utl-003 | B | pass | ok |
| uc-utl-004 | B | pass | ok |

`media.screen.capture` and `record` are a known T-411 shortfall: the portal methods are not in the Linux helper yet (also in `tasks/TODO.md` section 5).

## Findings for the integrator (from the end-to-end run)

1. **`dev-infra` gets no helper in the committed manifest.** `config/tool-servers.json` has no `optionalEnv: ["OMNIS_NATIVE_HELPER"]` on `dev-infra`, so on Linux and Windows the dev shell, and everything that runs through it (`pkg`, `sys`, `docker`, `cloud`, `git resolve`), answers `E_UNSUPPORTED` ("no PTY bridge"). The test applies the line in its own copy. I did not change `config/` because on macOS it would move the dev shell from the python bridge to the helper. Needs your decision.
2. **Idempotency keys are static per capability.** The executor passes `capability.idempotency_key`. The tools key their result cache on it: a second call of the same mutating capability with other arguments is `E_DENIED` ("idempotency key was already used with different arguments"), and the same arguments replay the first result without applying. In a real session the second volume change would fail. The key must be unique per call (task id and node id). The test gives each task its own key so the tasks stay independent.
3. **Tier 3 inside the tool, tier 2 in the runtime.** `dev.sys.install` with apt through `pkexec` is tier 3 in the tool, but the runtime plans it at the capability's static tier 2 (voice may approve). The tool's own confirmation is an argument (`policy.allowed_tier`; `confirmed` for `native.power.transition` and `native.app.kill`) that nothing injects after the user's click; the planner has to supply it.
4. The five gaps above.
5. Per-platform JSON schemas: the native-os tools publish a partial `inputSchema` (`native.net.wifi` lists only `action`), so a client cannot learn the real arguments from the contract. The Windows check calls those tools instead.

## What stands in for the desktop (Linux run)

- Helper fixtures (`OMNIS_<GROUP>_FIXTURE`): audio, display (a built-in and an external mode list), power (a battery), connectivity (Wi-Fi networks, volumes), apps and windows, utilities (pasteboard). NetworkManager, logind, UPower, a window manager and PulseAudio are not in the container.
- Stand-in CLIs: `docker` and `aws` (`docker/linux-test-standins/`, installed in the image because the tools run them under a fixed PATH), and in the test: `npm`, `apt-get`, `pkexec` (pass-through), `code`, `ast-grep` (a small scanner). `git`, `bash` through the helper's PTY, `rg`, `pytest`, `ffmpeg`, `vips`, `pandoc`, `soffice`, `pdftotext` and the file tools are real.
- Input files are built on the spot (a PNG, a PDF, a clip through ffmpeg, git repositories with a local remote and a merge conflict).

## Known limits (documented, not failures)

- **Wayland:** global hotkeys are unavailable, so the tray item and the shell chord are the kill switch. Window tiling and focus are X11 only (`wmctrl`, `xdotool`).
- **Calendar:** `util.calendar.*` is `E_UNSUPPORTED` on Linux (no system store) and Windows (not implemented).
- **GUI automation:** `gui-automation` is darwin only; AT-SPI and UI Automation are not built. Windows `media.image.remove_background` is `E_UNSUPPORTED` too.
- **Linux capture and recording:** no portal methods yet. **Windows:** recording `E_UNSUPPORTED`, capture uses GDI (DRM video is black), Night Shift and Focus have no API, Bluetooth connect, disconnect and battery and volume remount are `E_UNSUPPORTED`, a keychain secret is capped at 2560 bytes, virtual desktops are not exposed.
- **Players:** Linux needs `playerctl` (MPRIS); the player enum is Apple Music and Spotify only.
- Windows search needs Everything, Windows Search or `rg`; the dev shell needs Git for Windows' `bash.exe`; PowerShell is out of scope (ADR-0010).

## Manual steps still owed

**Windows** (a Windows 11 PC or VM; the full checklist is `tasks/TODO.md` section 3, "Windows"):
1. Build the shell, watchdog and `omnis-native-helper.exe` (`cargo build --release -p omnis-helper-windows --features bin --target x86_64-pc-windows-msvc`), run the whole suite there.
2. Run the helper's manual check (`omnis-helper-windows/README.md`).
3. Run the 37 grade-A Windows golden tasks live, starting from the "Windows grade-A" list in the plans (`fixtures/phase-4/plans/*.json`, section `win32`), and change a plan's status only after it ran. Pay special attention to the six tasks with the shared tool gaps.
4. The T-401 and T-402 checks in `tasks/TODO.md` (ConPTY shell via Git Bash, ports and kill, registry env, winget, bridge registry, meeting openers, LibreOffice, Credential Manager).
5. Kill switch on Windows, WebView2 Realtime voice.

**Linux desktop:** on GNOME Wayland and an X11 session: audio, brightness, Wi-Fi, notifications, Secret Service, the tray, the kill switch (tray item), WebKitGTK WebRTC.

## Needs from the integrator

- Decide findings 1 to 3.
- Apply the `optionalEnv` line (finding 1) if you want it in `config/`.
- Decide whether the six shared tool gaps block the gate or become follow-up tasks.
- Gate 4 stays open until the Windows live run.
