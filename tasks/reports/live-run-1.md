# Live run 1 — first start on the owner's Mac (2026-10-22/23)

**Scope:** the first live use of Omnis on macOS: the M2 Air, the owner's OpenAI key and the real OpenAI API. This report covers what failed, what was fixed and how the app is run now. Final `main` at the end of the run: `3e5fee0`, plus the docs commit for this report.

## 1. How to run
- **Start:** `~/.omnis/run-omnis.sh` in Terminal.app, not the VS Code terminal. It first stops any leftover daemons, then runs `tauri dev`. The window opens about 10–20 s after start.
- **Stop:** Ctrl+C. Since T-030 the daemon exits with the app.
- **Window:** closing it hides it; ⌘⇧Space brings it back. The tray menu offers Show Omnis, Kill switch and Quit.
- **Key:** the OpenAI key is only in the macOS Keychain, under service `omnis.cred.openai` and account `omnis`. No file holds it.
- **Models** (`~/.omnis/gateway.json`):
  - `fast` and `reason` are `gpt-5.6-luna` (owner choice);
  - `embed` is `text-embedding-3-small`, used only for tool descriptions;
  - the `voice`, `transcribe` and `computer` aliases are unused in the current setup.
- **Voice:** the default mode is **dictate**. Push-to-talk records, Apple on-device speech produces text, and the text is submitted like a typed command. No OpenAI voice, no `voice.turn` and no spoken replies.
- **Node:** Apple Silicon Node v24.21.0 at `~/.local/node-arm64`, with pnpm 12.14.0. It is first on PATH in `~/.zshrc` and the run script. `node_modules` was reinstalled for arm64. The Intel Node in `/usr/local` is untouched but no longer used here.

## 2. Failures found live, and fixes

| # | Symptom | Cause | Fix | Commit |
|---|---|---|---|---|
| 1 | `omnisd failed to start: indexing capabilities failed` | Embeddings were posted to `/v1/responses`. The launcher hid the cause. | T-026: `gateway.embed`/`embedMany` call `/v1/embeddings`, the retriever sends batches of 100, and `E_INDEX` shows its cause. | `ea3b4f9` |
| 2 | The app ran but no window appeared | The window was hidden at launch, and the tray icon can sit behind the notch. | The window opens on launch. | `73ce351` |
| 3 | "the daemon is not reachable" on start | UI calls ran before the daemon listened, which takes 10–20 s while indexing. | The bridge retries `E_DAEMON_UNAVAILABLE` for up to 30 s (T-030). The first stopgap was in the controller. | `d601680`, `0de29ee` |
| 4 | "hi" → "the task failed unexpectedly" | The transport posted caller payload objects as the Responses `input` and returned the raw `output` array. OpenAI answered 400. `TransportError` was not a known error, so the cause was hidden. | T-027 maps the request: `instructions`, a user message holding the payload as JSON, and `text.format` json_schema. A non-object root is wrapped as `{result}`, and `output_text` is parsed back. `TransportError` is now surfaced. | `aaab99f` |
| 5 | The battery read succeeded but the task failed | The planner invented a postcondition field, `battery_status_available`. Tools do not declare their output fields. | T-029: tier-0 nodes drop their pre and post conditions. A field missing from `after` is treated as "unverifiable", while a present field with a wrong value still fails. | `ee18eaa` |
| 6 | "model output was not a structured graph" | gpt-5.6-luna sends `rollback: ""` for "none". | An empty rollback is read as absent. | `6acb38b` |
| 7 | "the daemon is not reachable" after restarts | Ctrl+C orphaned daemons (setsid). Three daemons were found at once. An old daemon closing unlinked the new daemon's socket; libuv unlinks the listening path itself on close. | T-030: `OMNIS_PARENT_PID` watch, so the daemon exits with the shell (verified live: exit under 4 s). Socket ownership by dev/ino, with a newer daemon's socket held aside during close. The run script also kills leftovers. | `0de29ee` |
| 8 | Tasks finished with no answer, for example no battery percentage | Events carry only field names by design, and nothing composes an answer. | T-031: on success with at least one tier-0 result, `fast` writes a reply of up to 1000 characters, shown under "Finished". It uses `record_content: false`, is never stored, and marks untrusted results. | `3e5fee0` |
| 9 | "what can you do?" → "task graph does not match the executor schema" | The model correctly returned zero nodes, and an empty graph was treated as invalid. | T-031: `E_NO_STEPS` leads to a direct answer from `fast`, using the capability domains. | `3e5fee0` |

**Owner request:** T-028 adds **dictate** voice mode and makes it the default everywhere (`15aa45d`, `23538ad`).

## 3. Verified live (isolated test daemon, real API, gpt-5.6-luna)
- "hi" → `needs_input` ("How can I help you?").
- "what is my battery level" → `native.power.battery`, tier 0, auto → succeeded.
- "how much free disk space do I have" → `native.diag.resources` → succeeded.
- Killing the daemon's parent → the daemon exits within 4 s and removes its socket.

**Not yet verified live:**
- the T-031 reply text in the window;
- the "what can you do?" direct answer;
- dictate mode end to end, from microphone to task;
- any mutating (tier ≥1) task with a confirmation.

## 4. Tests
At `3e5fee0`, on arm64 Node 24: lint and typecheck are green, and `pnpm test` gives 2067 passed and 27 skipped. `cargo test` for the shell gives 70 passed.

Two tests failed once under load and passed on rerun: `launcher.test.ts` "hides capabilities of a down server", which timed out at 30 s, and `voice-helper.test.ts` "a missing model falls to kokoro". Both are tracked as flaky.

## 5. Open items from this run
- **Ledger note for unverifiable postconditions (T-029):** today it is a log line only, because `StoredNode` has no note field.
- **Replies after a daemon restart mid-task (T-031):** these see only the nodes run since the resume, because `after` is never persisted.
- **Re-plan path (T-031):** a re-plan that comes back empty still fails, instead of answering. Kept on purpose (2026-10-23): the only re-plan follows a replay step that failed before anything committed, and that failure is what the user needs to see.
- **Computer use:** the `computer` alias has no tool-call wiring for the Responses API (T-027 README Questions).
- **Output fields:** capabilities declare no output fields, so the planner still guesses them for tier ≥1 postconditions. Consider declaring `after` keys in the capability metadata.
- **Strict schemas:** the Responses request uses `strict: false`. Moving to strict schemas needs every field required and `additionalProperties: false`.
- **Flaky tests:** the two tests in §4.
- **Still from before this run:** T-025 (tools read the grant), the ADR-0011 security re-review, and the final live pass on Windows and the Linux desktop.

## 6. Code review of the live-run changes (2026-10-23, main chat)
Reviewed T-026 to T-031. All findings were fixed in the same commit.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | High | With an empty plan, the direct answer could claim an action ("I've turned on your hotspot"). | `answerDirectly` sends a rule: no action was taken, never imply one, and say plainly when something can't be done. |
| 5 | High (safety) | An orphaned watchdog never exited. The heartbeat path is shared, so a newer daemon's heartbeat kept it alive, and it held ⌃⌥⇧. for a dead group. A stale heartbeat could SIGKILL a reused pgid. | The watchdog exits as soon as `kill(-pgid, 0)` reports the group gone. It does not release the shared input lock. Verified live. |
| 3 | Medium | One specialist with no steps threw away the other specialists' steps. | `routeAndPlan` skips `E_NO_STEPS` parts and answers directly only when every part is empty. |
| 4 | Medium | A dictation transcript arriving after stop was still submitted. | The listen epoch is recorded at `listen.start`, and stale finals are dropped. |
| 6 | Medium | A missing precondition field failed state-changing steps, the same class of bug as live failure 5. | A missing field counts as unverified and is logged by name. The planner rule now covers preconditions. Tier and confirmation remain the safety gate. |
| 8 | Medium (privacy) | The answer step sent mail, document, page, clipboard and screen content to OpenAI. | Owner decision: such results go to the model as shape only (field names, counts, types), using `untrusted`/`untrusted_output` or the prefixes `util.clipboard.`, `gui.`, `comms.`, `docs.`, `browser.`. Plain device state is sent as values. |
| 2 | Low | The answer request ignored the user's clarification answers. | It uses `intentOf()`. |
| 7 | Low | Replies built from untrusted content were not labelled. | Resolved by #8: untrusted values never reach the reply model. |

**Checked and fine:**
- the T-027 request and reply mapping;
- the T-029 postcondition logic;
- T-030: the parent watch, socket ownership, the supervisor env, and the bridge retry. The retry happens only on a failed connect, so no request is ever sent twice.

**Tests:** lint and typecheck green; `pnpm test` gives 2071 passed and 27 skipped; watchdog `cargo test` gives 12 passed; the Windows `cargo check` is clean.

## 7. Review, part 2: safety core and tool servers (2026-10-23)

| Area | Verdict |
|---|---|
| Policy engine (`policy/engine.ts`, `match.ts`) | Sound: tiers only rise, the whole graph is classified first, tier 3 is never voice-approvable. **Low:** the preview's path-key list misses `attachments`, `output_path`, `backup_dir`, `cwd` and nested `image_path`. The tools confine these themselves and refuse (fail closed); the T-025 declared `path_keys` closes the gap. |
| Taint tracker | Sound: NFKC normalization, 8-character windows plus entity hashes, hashes only on disk. The executor gates at the effective tier, raises included. |
| Grant bridge (`legacyArgsFromGrant`) | Correct. With unknown accepted keys it passes no roots, so the tool fails closed. |
| **Dev shell policy** | **Critical, fixed in `cb760b7`.** `rm -rf ..`, `cd .. && rm -rf x`, `find .. -delete`, `rm -rf ${HOME}`, `rm -rf $X`, `rm -rf $(cat list)`, `curl … \| sh`, `bash -c` and `xargs` all ran at tier 2, which is auto in notify mode. Every operand is now a candidate path; `cd`/`pushd` are tracked; the parser keeps expansions; and variables, substitutions and opaque commands count as outside every root (tier 3, confirmed with the exact command). Docker, cloud and git go through the same check. Side effect: `echo $(date) > notes.txt` now asks for confirmation. |
| Files crud | Sound: realpath confinement, an entry-mode final symlink, "a granted root cannot be trashed", and an undo journal. Batch rename is single-segment only. |
| **GUI automation** | **High, fixed in code (`0ee1a4c`), not installed yet.** A tier-2 GUI step could press Omnis's own Confirm button, or send Return to it, and approve a tier-3 action as a click. The helper now refuses to target Omnis. The installed helper is still the old one: a rebuilt unsigned binary loses Keychain access to the API key, so it needs the owner's "Always Allow" or Developer ID signing. |
| Native macOS | Tiers are right: `app.kill` and `power.transition` are tier 3. |
| Codex worker | **Functional gap:** disconnected in this build (`E_UNSUPPORTED`). |

## 8. Review, part 3: fixes (2026-10-23)

| # | Severity | Finding | Fix | Commit |
|---|---|---|---|---|
| 1 | **High** | `comms.message.send` worked out which recipients were external, including Slack and Teams guests and other tenants, but only reported them. The harness matches email domains only, so a chat message to an external user was sent at tier 2, which is automatic in notify mode. | The dry run reports `required_tier: 3`, so the probe holds the step for a tier-3 click. A live send without a covering grant is refused with `required_tier`, before the journal. | `e85bbe1` |
| 2 | Medium | The confirm sheet followed the newest task, so a second request hid a waiting tier-3 confirmation. The in-memory task list grew without bound. | Confirm and takeover show the oldest task that is waiting. At most 50 finished tasks are kept. | `ef014bd` |
| 3 | Low | The plan preview missed `attachments`, `output_path`, `backup_dir`, `cwd` and nested `image_path`. | Added to the fixed path keys and matched at any depth. | `061ed38` |
| 4 | Low | A failed recipe replay whose re-plan found no steps lost its own failure reason. | A re-plan with no steps returns null, so the replay's own failure stands. | `0144e02` |

**Checked and sound:** the browser. Actions declare `page_url`, `action_label` and `field_purpose`, the tool checks them against the live page (`verifyDeclared`), and the harness raises payment and publish actions to tier 3 from those checked values.

**Tests:** lint and typecheck green; `pnpm test` gives 2079 passed and 27 skipped. The golden scanner now skips `testing/` fixtures.

**Still open (needs the owner):** installing the GUI self-target helper (Keychain access, see §7), and Developer ID signing.

## 9. Architecture improvements from the Whittle review (2026-10-23)
Decision record: `docs/adr/0012-task-taint-and-shell-sandbox.md`.

- **Voice:**
  - Dictation no longer forces US English. It listens in the Mac's language (`en-IN` here); commit `64c2d61`.
  - The rest of voice still needs the exact symptom from the owner.
- **Task-level taint:**
  - A send, post, upload, form fill, typed text, networked shell call or third-party tool is held for a confirmation once the task has read a page, an email or a document, even when the wording shares nothing with that content.
  - The confirm sheet says why.
  - The ledger records `held.reason: tainted_task`.
- **Shell sandbox:**
  - Checked live on macOS 26.6:
    - a write outside the granted folders is refused ("operation not permitted");
    - a connection to an outside address fails at once;
    - a name lookup fails;
    - localhost still works.
  - `(allow network* (local ip "localhost:*"))` lets every connection through on macOS 26. The profile avoids it, and a test pins that.
- **The shell reads the grant:**
  - An outside-root command now reaches the user as a tier-3 click.
  - A voice "yes" is refused.
  - Previously it failed with no way to approve it.
  - Two T-024 exploit tests were updated to this stronger behaviour.
- **Tests:** 2099 passed, 27 skipped, 0 failed. Typecheck and lint are clean.

## 10. Built after the Whittle review (2026-10-23)
- **Step-by-step loop (ADR-0013).**
  - "Delete the largest file in work" now runs a lookup, plans the delete from the result, asks for the tier-3 click and answers.
  - Each added step goes through the same policy, probe, confirmation and taint holds as the first plan.
- **Steering notes.** "Add to running task" in the command bar. The note is planned with at the next round.
- **Long results.** The head and tail are kept and the omitted size is marked, so command errors at the end are not lost.
- **Prompt catalog (ADR-0014).** All harness prompts and limits are in one versioned file with a pinned hash.
- **Model trust (ADR-0014).** An unknown planning model can't auto-run tier 2 steps or plan tier 3 steps.
- **Not built:**
  - encrypted task text, which needs a Keychain item with the owner present;
  - streaming replies, which are low value now.
- **Tests:** 2116 passed, 27 skipped, 0 failed. Typecheck and lint are clean.

## 11. Voice: stuck on "Thinking" (2026-10-23)
- **What the user saw:** hold to talk, then the orb stays on "Thinking" forever and no task is created.
- **Cause 1, in the helper.**
  - The helper turns on Apple's echo cancellation. With the current audio devices that fails: "AUVoiceProcessor … input and output formats do not match (-10875)".
  - So the audio engine never started.
  - **Fix:** fall back without echo cancellation, and report it as an `audio.note`, not an `error`.
- **Cause 2, in the UI.**
  - The clients sent `listen.start` and `listen.stop` without waiting for an answer, so the helper's refusal (`ok: false`) went unseen.
  - **Fix:**
    - wait for each reply and show a plain reason;
    - give up with a message if no text comes within 20 s;
    - stop listening when the button was released while the engine was starting.
- **Verified:** the real recognizer, fed a WAV through the new `OMNIS_VOICE_LISTEN_FILE` seam, returned "Find the biggest file in Downloads" 0.1 to 0.2 s after stop. Before the fix it failed with "audio engine could not start".
- **Installed:** the fixed helper is in `~/.omnis/bin/omnis-voice-helper`. The backup is `omnis-voice-helper.bak-2026-10-23`.
- **Second try ("the voice engine did not answer").**
  - Turning echo cancellation on builds an aggregate of the microphone and the speakers. Turning it off again reconfigured the devices, and `AVAudioEngine` stopped itself ("iounit configuration changed").
  - `listenStart` also had a path that never replied.
  - **Fix:**
    - echo cancellation is opt-in (`OMNIS_VOICE_ECHO_CANCEL=1`);
    - the engine restarts on `AVAudioEngineConfigurationChange`;
    - a superseded start replies `listen_cancelled`.
  - The new helper is installed and was restarted inside the running app.
- **Third try ("No text came back").**
  - With echo cancellation off, the input node was first touched after the engine had started. That changes the graph, so the engine stopped 7 ms after the microphone opened (`IOState [1,1]` → `[0,0]`), and the recognizer got no audio.
  - **Fix:**
    - the input node joins the graph before the first start;
    - `MicInput.start` restarts a stopped engine.

## 12. T-025 finished (2026-10-23)
- **Tools read the grant.** Every tool now takes its approval, roots and executable from the harness grant, never from the plan.
  - Shared helpers: `grantRootedArgs`, `grantSuppliedArgs`, `grantApproval`.
  - Refusals carry `required_tier` and `required_triggers`, and dry runs report their tier to the probe.
- **Acceptance tests:**
  - no published schema takes a reserved key;
  - harness tier ≥ tool dry-run tier over a corpus. This found docker's undeclared path keys, now fixed.
- **Bugs found while finishing:**
  - Docker and cloud `publish` dropped the approval fields.
  - In notify mode a resend went out without asking. It now always asks, with a plain "may already have been sent" read-back.
  - Docker supplied `roots` to tools whose strict schema refuses it.
- **Cleanup:**
  - Computer use carries a grant.
  - The fixtures are clean (107 keys removed).
  - The bridge and the four filters are gone.
  - dev-infra gets the PTY helper in the manifest.
- **Not run here:** the Linux golden run (Docker).

