# Omnis — to-do tracker

The single list of everything still open. `tasks/STATUS.md` remains the per-task board; this file also tracks live checks, owner actions and follow-ups. Tick items as they close and add new ones at the bottom of their section.

Last updated: 2026-10-23, after the follow-up fixes. Pushed to `origin/main`.

**Resume here:**
0. **Live run 1 is done.** See `tasks/reports/live-run-1.md`: T-026 to T-031 are merged and the app runs on the owner's key with gpt-5.6-luna and dictate voice. Next is the main-chat code and functionality review (2026-10-23), then the live checks still open in that report (§3).
1. **T-025 (tools read the grant): done 2026-10-23.** Every tool takes its approval, roots and executable from the harness grant; risky dev actions are held for confirmation at the right tier. Only the Linux golden run is still to be repeated (see below).
2. **Re-run the security review** of ADR-0011 after T-025 merges.
3. **Final live test pass** (§3): macOS voice and permissions, Windows, and the Linux desktop.

## 1. Builds in flight
- [x] **B13 — local voice (ADR-0009).** Merged; see `tasks/reports/B13.md`.
  - [x] T-307: voice I/O engine (`omnis-voice-helper` + speech sidecar + bench). Merged as `e4566d5`.
  - [x] T-308: local front-of-house (`voice.turn`), persona local voices, shell supervision, settings and audition. Merged as `5161563`.
  - [x] Merge both. Re-check the lockfile and the `uv.lock`. Full suite ×3, `cargo test` (shell and watchdog). Write `tasks/reports/B13.md`.

## 2. Build queue
- [x] **T-309 — no content in gateway logs for voice.** Merged as `2d3917b`. The gateway log and tracer record the redacted model input, so `voice.turn` transcripts and replies reach local logs. Add a per-call `record_content: false` option and use it for `voice.turn`. Needed before the final test pass.
- [x] **B14 wave A**:
  - [x] T-501: onboarding and just-in-time permissions. Merged as `488dcc3`.
  - [x] T-503: ledger viewer and opt-in diagnostics. Merged after T-501, with additive conflicts resolved.
- [x] **B14 wave B:** T-504, Settings window plus an accessibility pass. Merged as `f50e831`; see `tasks/reports/B14.md`.
- [ ] **Phase 4: Windows and Linux (ADR-0010, `tasks/B15-builder-rules.md`).**
  - [x] Wave A: T-403 TS platform layer and IPC token (merged `973ee80`); T-404 Rust host portability (merged `142ab73`); T-410 Rust Linux helper (merged `a5ff9a1`).
  - [x] Wave B (all merged): T-405 native-os server wiring; T-400 Windows helper; T-411 Linux tool adapters; T-401 Windows tool adapters; T-402 Windows browser, comms and docs.
  - [x] Wave C: T-406 phase-4 evals (merged; Linux 38/44 grade A end to end, 6 tool gaps; Windows 37/37 aligned) and T-420 local voice (merged).
  - [ ] Gate 4: draft in `tasks/reports/gate-4.md`. It passes only after the live Windows and Linux desktop runs (§3).
  - [ ] **Safety fix first (ADR-0011, B16):** T-024 (grant envelope, reserved keys, tier probe, per-call idempotency), then T-025 (tools read the grant, parity test, dev-infra helper env). The security review confirmed planner-controlled elevation, tier mismatches and static idempotency keys, all reproduced.
  - [ ] Tool gaps from T-406: git clone and push remote boundary; Wi-Fi connect needs the credential broker in native-os.
    - [x] `dev.ide.open` opens the installed editor (macOS `open -b`, Linux PATH, Windows `Code.exe`/`idea64.exe`). Fixed 2026-10-23.
    - [x] `dev.docker.build` and `dev.docker.run` read the id the CLI prints (`build --quiet`, `run --detach`), with 10 and 5 minutes to run. Fixed 2026-10-23.
    - [x] `files.convert.doc`: md, html and docx pairs added; txt is read as CommonMark (pandoc has no `plain` reader). Fixed 2026-10-23.
- [ ] **Phase 5 product items that need outside accounts:**
  - [ ] T-500: ephemeral-key backend. Needs a hosting decision; v1 stays bring-your-own-key.
  - [ ] T-502: signing, notarization and updates. Needs an Apple Developer ID.

## 3. Final test pass (live, on this Mac, at the end)
Run these with the owner after the last build merges. Record results in `tasks/reports/final-live.md` and fix issues as follow-up tasks.

**Setup**
- [ ] Build the main helper and set `OMNIS_MACOS_HELPER`.
- [ ] Build the voice helper and set `OMNIS_VOICE_HELPER`.
- [ ] Build the watchdog (`SDKROOT=…/MacOSX26.sdk`).
- [ ] Launch with `tauri dev`.

**Onboarding (T-501)**
- [ ] Fresh data dir. Walk every step: API key into the Keychain, folders, voice, permissions overview.
- [ ] Each permission is asked for only on first use. A denied one shows the card, and "Open System Settings" works.

**Voice, local mode (ADR-0009)**
- [ ] Download a Premium or Enhanced macOS voice (System Settings → Accessibility → Spoken Content). Pick it as the neutral voice.
- [ ] Install the models from Settings (Qwen3-TTS, Kokoro, Parakeet). The integrator fills the `models.lock.json` sha256 pins first.
- [ ] "Prepare voices" builds a designed clip for each persona.
- [ ] Record the 40 bench phrases (`bench record`), then run the bench (`OMNIS_VOICE_LIVE=1`) and review `tasks/reports/voice-bench.md`:
  - [ ] STT: `apple` vs `parakeet`. Set the default.
  - [ ] TTS: `designed` vs `instruct` vs `kokoro`. Check against the latency budget; set the default strategy.
- [ ] Audition every persona by ear. Velvet stays warm and never drifts into anything sexual.
- [ ] Composite task by voice ("find the PDFs I downloaded this week and summarise them in a doc"): narration plays and the timeline updates.
- [ ] Tier-2 by voice: the read-back is spoken in the neutral voice, word for word, and "yes" approves.
- [ ] Tier-3 by voice: the voice sends you to the confirm sheet, and a spoken "yes" does nothing.
- [ ] Barge-in: pressing push-to-talk cuts playback. "Stop" cancels the task.
- [ ] Kill switch (`Ctrl+Opt+Shift+Backspace`) halts the daemon, tools and voice helper.
- [ ] Persona switch changes delivery only; the same confirmations appear.
- [ ] Network panel and logs: no audio leaves the Mac, and no transcript text appears in logs or the ledger.

**Voice, Realtime mode (gate 3 sign-off, `tasks/reports/gate-3.md` steps 1–8)**
- [ ] Run steps 1–8 with the OpenAI key, including whether `reasoning.effort` is accepted.
- [ ] Mark gate 3 PASSED.

**Connectors and tools (manual checks listed in each README)**
- [ ] Gmail, Microsoft Graph mail, IMAP/SMTP.
- [ ] Slack, Teams.
- [ ] Keychain credential broker.
- [ ] Browser extension and native-messaging bridge.
- [ ] Meetings: join, mute, camera, share.
- [ ] GUI automation live (`OMNIS_GUI_LIVE=1`).
- [ ] Media: transport, Vision background removal, screen capture and recording, AV trim.

**Windows (needs a Windows 11 PC or VM; nothing Windows-specific has run yet)**
- [ ] Build the shell, watchdog and `omnis-native-helper.exe` on Windows. Run the full suite there.
- [ ] T-400 helper: build with `cargo build --release -p omnis-helper-windows --features bin` and run the 11-step manual check in `packages/tools/native-os/helpers/rust/omnis-helper-windows/README.md` (audio and `IPolicyConfig` route switch, WMI and DDC brightness, mode and arrangement, Wi-Fi temporary profile, USB eject with a blocker, power transitions last, Store-app launch, toast, Credential Manager, microphone consent, `proc.kill_tree`, ConPTY pid line).
- [ ] Walk through the T-400/T-401/T-402 READMEs' manual checks: volume, per-app volume, Wi-Fi, windows, Credential Manager, the ConPTY shell via Git Bash, winget, the browser bridge registry, meetings openers, LibreOffice.
- [ ] T-402 browser, comms and docs on Windows (helper methods `registry.set_user_key` and `apps.open_url`):
  - Install the bridge (`installBridge` with the `windows` block). Confirm `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.omnis.bridge` and the Edge key point at `%LOCALAPPDATA%\Omnis\browser-bridge\com.omnis.bridge.json`, and that the manifest's `path` is the `.cmd` beside it.
  - Load the extension in Chrome and in Edge; `browser.tab.list` works through the bridge. Run `reg add` for any other key through the helper and confirm `E_DENIED`.
  - Start omnisd with the `omnis-bridge` credential stored: the browser-bridge server gets `OMNIS_BRIDGE_SECRET` (visible only as "configured", no secret in logs); with the credential deleted, its calls answer `E_UNSUPPORTED` with the install steps.
  - Agent browser: with `OMNIS_CHROMIUM_PATH` unset, a page opens in the installed Edge (then Chrome) using the Omnis agent profile, not the user's; with neither installed, calls answer `E_UNSUPPORTED`.
  - Meetings: `meeting.join` on a Zoom link, a Teams link and a Meet link opens the Zoom app, the Teams app and the default browser (no console flash). The GUI controls (mute, camera, share) stay `E_UNSUPPORTED` until a GUI port is composed.
  - Docs: with LibreOffice in `%ProgramFiles%\LibreOffice` (not on PATH) an xlsx recalculation runs; `pdftotext` on PATH extracts text; without either, `E_UNSUPPORTED` names the missing tool.
  - Comms OAuth: connect Gmail or Graph and check the token bundle fits Credential Manager's 2560-byte blob (a larger one fails with `E_UNSUPPORTED`); entries `omnis.oauth.*` appear in Credential Manager.
  - UI text: onboarding, voice settings and diagnostics say "Credential Manager", "this PC" and "Windows", not "Keychain", "this Mac" or "macOS".
- [ ] T-401 tool adapters (files and dev), on Windows 11 with Git for Windows, ripgrep, Everything with `es.exe` (optional), Spotify, winget and the helper (`OMNIS_NATIVE_HELPER`):
  - [ ] `files.search.query`: with `es.exe` on PATH (then renamed away: Windows Search through the helper, then with `rg` only); a name, an extension and a `content` search; an `author` filter says `E_UNSUPPORTED`; a folder the index does not cover is found by the `rg` walk.
  - [ ] `files.crud.set_permissions` with `hidden: true`: the Hidden attribute shows in Explorer and `attrib`, a read back says `hidden`, undo clears it.
  - [ ] `media.player.state` and `media.player.control` with Spotify: play, pause, seek, next; `volume` is `E_UNSUPPORTED`. `media.screen.capture`: full, region, a window (also covered), the clipboard, `.jpg` is `E_UNSUPPORTED`; `media.screen.record` is `E_UNSUPPORTED`.
  - [ ] `dev.shell.run` in Git Bash through ConPTY: `echo`, a non-zero exit, a 2 s timeout on `sleep 30` (the whole tree ends), a background job, output has no escape sequences; with Git renamed away it is `E_UNSUPPORTED` with the install hint; the System32 `bash.exe` (WSL) is never used.
  - [ ] `dev.port.lookup` and `dev.port.kill` on a dev server (`node`): owned, killed with its children; a port held by `svchost` or another account is refused; protected names are never ended.
  - [ ] `dev.env.set` with `target: "registry"`: set, append a folder to `Path` (a new terminal sees it), clear, undo each; `Path` set and clear are `E_DENIED`; check `HKCU\Environment` in `regedit` and the 0600 `registry.json` backup.
  - [ ] `dev.sys.install` with `manager: "winget"`: query, a user-scope install and its undo (tier 2), a machine-scope install (tier 3 refused without confirmation, UAC prompt after it).
- [ ] Kill switch on Windows: the hotkey halts tasks and tool processes, and the daemon survives.
- [ ] Windows resource embedding (icon and version info) in a real `tauri build`. T-404's cross-check stubbed the resource compiler.
- [ ] Job Object assignment race: children are assigned right after spawn, not created suspended. Decide whether to switch to create-suspended and resume.
- [ ] Realtime voice in WebView2.
- [ ] **T-420 local voice (the voice helper's Windows adapter is only compile-checked):**
  - [ ] Build `cargo build --release -p omnis-voice` (binary `omnis-voice-helper.exe`), set `OMNIS_VOICE_HELPER` and `OMNIS_SPEECH_SIDECAR` (the `apps/speech-sidecar` directory; `uv sync --extra onnx` there). With both set and nothing chosen in Settings, voice mode defaults to Local; with either missing, to Realtime.
  - [ ] Run `omnis-voice-helper.exe --voice` and type the lines from `omnis-voice/README.md`: `voices.native` lists the OneCore voices (with the "Natural" ones marked `premium`); a neutral `speak` is spoken by a OneCore voice (`speak.segment` engine `native`, no `fallback_reason`) and never reaches the sidecar.
  - [ ] `stop` and a `listen.start` during speech cut the audio at once (under 50 ms to the reply, no tail).
  - [ ] Microphone: `--record %TEMP%\t.wav 3` writes audio; `listen.start` with `engine: parakeet` then `listen.stop` returns text once the Parakeet ONNX model is installed from Settings. `error voice_processing_unavailable` appears only when the communications endpoint was not found. Check echo: with speakers on, the transcript of a quiet room should not contain the helper's own speech (WASAPI communications processing is best effort; cpal cannot set the stream category).
  - [ ] Install `kokoro-82m-onnx` and `parakeet-tdt-0.6b-v3-onnx` from Settings (after the integrator pins them); persona voices speak with Kokoro (`designed` falls back with `model_missing`, by design). Decide from the bench whether Qwen3-TTS needs a Windows CPU path.
  - [ ] Kill switch ends the voice helper (its Job Object) and the sidecar with it; no `omnis-voice-helper.exe` or `python.exe` is left.

**Linux desktop (container tests cover the headless parts)**
- [ ] T-420 local voice on a real desktop: PipeWire and PulseAudio devices through cpal, speech-dispatcher with a real voice (not only espeak-ng), and echo cancellation with `pactl load-module module-echo-cancel` loaded (the helper selects the echo-cancel source; without it echo cancellation is off and only push-to-talk protects against self-hearing). Run the ONNX models after the integrator pins them.
- [ ] On a real GNOME Wayland and an X11 session: helper methods (audio, brightness, Wi-Fi, notifications, Secret Service), the tray, the kill switch (tray item; the global hotkey is unavailable on Wayland), WebKitGTK WebRTC for Realtime voice.

**Polish (T-503, T-504)**
- [ ] The ledger viewer shows "Verified". Export works.
- [ ] Diagnostics are off by default; once on, the file has no personal content.
- [ ] VoiceOver walkthrough of all panels; keyboard only, no mouse.

## 4. Owner actions
- [ ] Add the OpenAI key in Settings → API key.
- [ ] Download a Premium or Enhanced macOS voice (see §3).
- [ ] Record the 40 bench phrases (about 5 minutes).
- [ ] Optional: install arm64 Node 22 LTS. That removes Rosetta from the daemon and the toolchain workarounds.
- [ ] Optional: install full Xcode, or repair the Command Line Tools. That fixes SwiftPM (the `swift-package` dyld error) and the broken SDK 27, and would let us use Swift packages such as FluidAudio and TTSKit.
- [ ] Optional: replace the x86_64 Homebrew in `/usr/local` with arm64 Homebrew in `/opt/homebrew`.

## 5. Integrator follow-ups (Claude)
- [ ] Fill `apps/speech-sidecar/models.lock.json`: verify the Hugging Face repo names, then pin each revision and sha256. The installer refuses `"PIN"` entries.
- [ ] Pin the T-420 ONNX models too: `parakeet-tdt-0.6b-v3-onnx` (placeholder repo `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`) and `kokoro-82m-onnx` (placeholder `fastrtc/kokoro-onnx`). Verify the repos, then the revisions and sha256 values.
- [ ] The real `sherpa-onnx` and `kokoro-onnx` engines have never loaded a model; check them on Linux and Windows during the live pass.
- [ ] During the live bench, fix the `mlx-audio` and `parakeet-mlx` call shapes in `apps/speech-sidecar` `real_engines.py`. They have never run against real models.
- [ ] After the bench: record the chosen STT and TTS defaults in ADR-0009 and the settings defaults.
- [ ] Add the Parakeet CC-BY-4.0 attribution to About, and the Qwen3-TTS and Kokoro licence notices.
- [ ] Decide whether to remove Realtime mode (needs a new ADR) once local voice passes the live tests.
- [ ] Capability metadata for required OS permissions: replace T-501's `PERMISSION_FOR_CAPABILITY` UI table with a contract field (needs an ADR).
- [ ] Gateway transport: add native `tools` support. `voice.turn` and the planner currently pass tool schemas inside the structured input.
- [x] Align T-308 `MODEL_SIZES` (`apps/shell/ui/src/voice/localSettings.ts`) with T-307 `models.lock.json` names and sizes.
- [ ] Speech Recognition permission: during the live test, see whether `SpeechAnalyzer` triggers a Speech Recognition prompt. If it does, add `speech_recognition` to the voice helper `status` reply (ADR-0009 appendix A) and add a row to onboarding.
- [ ] Review T-501's `PERMISSION_FOR_CAPABILITY` guesses against real helper behaviour during the live test:
  - `gui.*` → accessibility, except `gui.vision.screenshot` → screen recording;
  - `media.screen.*` → screen recording;
  - `media.player.*` and `util.calendar.*` → automation;
  - `native.window.*` and `native.space.*` → accessibility.
- [ ] Folders chosen in settings reach the daemon only after a restart. Restart the daemon on change, or add an IPC to update roots live.
- [ ] Ledger "Outcome" column shows a result digest. A real ok/failed outcome needs a ledger schema field (ADR).
- [ ] Ledger rows written before T-503 have bare node ids and match no task filter. This is acceptable; note it in the viewer's empty state.
- [ ] Have the Tauri host set `OMNIS_APP_VERSION` from the app version, for diagnostics.
- [ ] Make tier-2 mode editable in Settings → General. It is read-only today, so `tier2_mode` must be added to `SettingsPatch` and the daemon restarted on change.
- [ ] Check in the real window that the confirm sheet's focus trap and Escape focus return behave as they do in jsdom.
- [ ] Decide whether to run CI on GitHub Actions `windows-latest` (pushes to `origin`; owner decision).
- [ ] Linux CI (`ubuntu-latest`) was red, because Swift-compiling tests ran unguarded there. T-403 and T-405 add the guards; confirm CI is green after the next push.
- [ ] Linux screen capture and recording: add an xdg-desktop-portal Screenshot method (`media.screen.capture`) to the Linux helper. Until then capture is `E_UNSUPPORTED` on Linux (T-411).
- [ ] Player on Linux: `music` maps to the active MPRIS player, because the player enum is Apple Music and Spotify only. A generic player value needs a schema change.
- [ ] Windows helper build flag: `cargo build --release -p omnis-helper-windows --features bin --target x86_64-pc-windows-msvc`, because the binary name is shared with the Linux helper. Put this in the packaging scripts (T-502), or rename the binaries.
- [ ] Credential Manager limits a blob to 2560 bytes, so large Gmail or Graph OAuth bundles may be refused on Windows. Split the item or store less (T-402).
- [ ] Wire a caller for `installBridge`: a settings flow that installs the browser bridge on each platform. Nothing calls it yet (T-402).
- [ ] The browser tool server now starts without `OMNIS_CHROMIUM_PATH` and answers `E_UNSUPPORTED`. Consider per-platform `requiredEnv` in the launcher.
- [x] `createHelperCall` passes `E_PARTIAL` (with the helper's survivors list) and `E_TIMEOUT` through; `dev.port.kill` on Windows reports them. Fixed 2026-10-23.
- [ ] Windows screen capture uses GDI: DRM video comes out black and minimised windows are refused. Consider Windows.Graphics.Capture later (T-401).
- [ ] Optional PowerShell profile managed block on Windows was not built (T-401).
- [ ] T-406 findings from the Linux end-to-end run (`tasks/reports/gate-4.md` has the evidence; none is Linux specific unless it says so):
  - `config/tool-servers.json`: the `dev-infra` entry has no `optionalEnv: ["OMNIS_NATIVE_HELPER"]`, so on Linux and Windows the dev shell never finds the helper's PTY and answers `E_UNSUPPORTED`. The e2e test applies it in its own copy of the manifest. On macOS the same line would move the dev shell from the python bridge to the helper, so it needs a decision.
  - The executor sends the capability's static `idempotency_key` (`node.capability.idempotency_key`). Within one tool server's life a second call of the same mutating capability with other arguments is `E_DENIED`, and the same arguments replay the first result without applying. The key must be unique per call (task id and node id). The e2e test gives each task its own key.
  - `dev.sys.install` (apt through `pkexec`, winget machine scope) is tier 3 inside the tool, but the runtime plans it at tier 2 (the capability's static tier), and the tool's own confirmation is an argument (`policy.allowed_tier`) that nothing injects after the user's click. Same for `native.power.transition` and `native.app.kill` (`confirmed`). Decide where the confirmation lives.
  - Tools that need an external service answer `E_UNSUPPORTED` on every OS today: `dev.ide.open` (no IDE launcher wired), `dev.git.clone|push|fetch|pull|sync` (no remote boundary), `native.net.wifi` connect (no credential broker in the native-os server). `dev.docker.build|run` read a JSON object from stdout that the docker CLI does not print. `files.convert.doc` has no md to docx pair, and a txt source makes pandoc exit 21 (`plain` is a writer).
  - Linux: `media.screen.capture` and `media.screen.record` (no portal methods in the helper yet), `util.calendar.*` (no store), `media.player.*` (`playerctl` missing in the image), `media.image.remove_background` are `E_UNSUPPORTED`.
- [ ] Planner: add an instructions slot for specialist hints (`agents/README.md`).
- [ ] Commit `SDKROOT` handling into the build scripts, or document it in the root README, so builds work without remembering it.

## 6. Known limits (accepted for now)
- Meetings GUI ports are interfaces only until the harness composes real ones.
- When untrusted content first appears mid-task after a tier-3 block, the user gets two prompts instead of one.
- macOS grade C/D items stay as documented limits: per-app volume, moving windows across Spaces, hotspot, WhatsApp.
- No wake word: push-to-talk only. Adding one means training our own openWakeWord model, because the stock models are non-commercial.
- Persona style is fixed per designed clip, not steered per sentence, unless the bench shows `instruct` fits the latency budget.

## Live run 1 follow-ups (2026-10-23)
- [ ] Ledger note for unverifiable postconditions (T-029 gap).
- [ ] A T-031 reply after a mid-task daemon restart only covers the resumed nodes.
- [x] An empty re-plan should answer, not fail (T-031). Decided 2026-10-23: no. The only re-plan is a recipe replay whose step failed before anything committed, so the step's failure is the true answer; a direct reply would hide it (runtime test "a failed replay whose re-plan finds no steps keeps its own failure").
- [ ] Declare the output (`after`) keys in capability metadata, so planner postconditions are grounded.
- [ ] Computer-use tool-call wiring for the Responses API.
- [ ] Strict json_schema (`strict: true`) once the schemas are compatible.
- [ ] Flaky under load: `launcher.test.ts` "hides capabilities of a down server" and `voice-helper.test.ts` "a missing model falls to kokoro".
- [ ] Live: T-031 replies, the "what can you do?" answer, dictate end to end, and a tier ≥1 task with a confirmation.
- [ ] **Install the GUI self-target fix (`0ee1a4c`):** swap in the rebuilt `omnis-macos-helper` while the owner is present to click "Always Allow" on the Keychain prompt, or sign the helpers with a Developer ID so rebuilds keep Keychain access.
- [x] **T-025:** add `attachments`, `output_path`, `backup_dir`, `cwd` and nested `image_path` to the harness path keys (done in the review; docker declares `context`, `dockerfile`, `cwd` and `file`).
- [ ] Connect the Codex worker (`dev.codex.exec` is disconnected).

## Whittle-derived architecture work (2026-10-23)
- [x] **ADR-0012 task-level taint:** once a task has read untrusted content, an outbound step (send, post, upload, form fill, typed text, networked shell, any third-party tool) is held for a confirmation naming the sources.
- [x] **ADR-0012 shell sandbox (macOS):** `dev.shell.run` runs under `sandbox-exec`; writes are confined to the grant's roots, cwd and temp; network, DNS, `open` and Apple Events are off; `network: true` is a new `network_access` trigger at tier 3.
- [x] `dev.shell.run` reads the harness grant (part of T-025) and reports `required_tier` on a refusal, so an outside-root command now asks for a click instead of failing.
- [x] Specialist scope keeps the `when` selectors (it dropped them).
- [x] Sandbox the fixed-command callers on macOS (2026-10-23): `dev.test.run` and port lookups run offline, writing only the roots, temp and the build caches; docker writes only its working folder (its HOME) and reaches the daemon over the socket; cloud CLIs keep the network and write only their temp config dir; the codex worktree check writes nothing. git and env stay unconfined (clone, push and installs need the network and write outside the roots).
- [ ] Linux shell sandbox (bubblewrap). Needs the Linux container to test.
- [x] `glob_delete`: a command string raises it only when it deletes (rm, rmdir, unlink, find -delete, Remove-Item…) and has a glob, not counting `$?`, `$*`, `$#` or `${…}`. Path arguments keep the old rule. Fixed 2026-10-23.
- [x] **Tool calls outlived by the launcher (found 2026-10-23):** every `tools/call` had the 10 s startup timeout, so a longer test run, conversion or build failed as "did not return a valid result". Calls now have a 15 min ceiling (`callTimeoutMs`), and cancelling a task sends MCP `notifications/cancelled`, which aborts the tool's signal in the server.
- [x] **ADR-0013 step-by-step loop:** after a run that read something, one call answers or adds the steps the results make possible (at most 4 rounds; private content shape-only).
- [x] **Steering notes:** `task.steer` and the "Add to running task" toggle.
- [x] **Long results:** head and tail kept, with the omitted size; the budget goes to the newest steps first.
- [x] **ADR-0014:** one versioned prompt catalog with a pinned hash; trust levels for planning models (an untrusted planner gets `ask` mode and cannot plan tier 3).
- [ ] **Encrypt task text at rest** (`tasks.sqlite` request text, clarifications, graph args). Needs a new Keychain item, so it waits for the owner to be present.
- [ ] Streaming replies: low value while replies are one or two sentences and dictation has no spoken output.
- [ ] Revisit navigation as an outbound step; an opt-in to show private content to the planner (would let "reply to that email" work).

## T-025 (tools read the grant): progress 2026-10-23
- [x] **Step 1 (`8fc7b26`):** shared grant gate; shell, env, git, native-os power/apps/display, files search and comms read `ctx.grant`; comms `resend` flow; force-push and docker-prune matcher fixes; phase-4 fixtures cleaned for the converted tools.
- [x] **Step 2:**
  - [x] docker, cloud, codex (ide, refactor, search-replace, worker), the test runner and ports, docs (docx, xlsx, pdf), file CRUD and the stub read the grant (`grantRootedArgs` / `grantSuppliedArgs`). Archive, convert, media and the browser take roots from the server's manifest, not the plan.
  - [x] `bin` is gone: docker and cloud find their CLI by name (manifest override `OMNIS_DOCKER_BIN`, `OMNIS_AWS_BIN`… first, then PATH).
  - [x] Acceptance test: no published schema of any server takes a reserved key (`t025-reserved-keys.test.ts`).
  - [x] Parity test over a corpus (`t025-parity.test.ts`); it found docker's undeclared path keys, now declared.
  - [x] Computer use carries a harness grant at the T5-raised tier (`viaToolInvoker`); a voice answer to a tier-3 action is a refusal.
  - [x] Reserved keys removed from every golden and injection fixture (107); the four T-024 filters and the `legacyArgsFromGrant` / `argKeys` bridge are gone.
  - [x] Manifest: dev-infra gets `OMNIS_NATIVE_HELPER` and the CLI overrides; the Linux golden patch is gone.
  - [x] Resend: the read-back says "This message may already have been sent. Send it again?", and a resend always asks, even in notify mode.
  - [ ] **Linux golden run (owner, Docker):** uc-dev-008 now expects a tier-3 confirmation, then `E_UNSUPPORTED` (no pkexec in the test image). Not run here: it needs Docker Desktop and a full image build. Run `docker/linux-test.sh`.
- [x] **Push:** the owner force-pushed the rewritten history; every commit on GitHub uses the personal email.

