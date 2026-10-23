# Project Omnis — Architecture & Decision Record (OpenAI-backed)

> Basis: `PRODUCT REQUIREMENT DOCUMENT (PRD).md` (45 use cases, 8 domains, 5 composites, safety section). The PRD contains no Gemini reference and the folder has no code, so the OpenAI switch is a clean-slate decision, not a migration.

## 0. Context

The PRD says *what* Omnis must do. It never says *how*. Left alone, a build from it becomes a pile of 45 scripts behind an LLM. This document turns it into a product architecture with these rules:

1. **Harness and tools are separate layers.** The harness (brain, policy, voice, memory) never touches the OS directly. The tool layer (capabilities) never decides anything. The only contract between them is a typed capability interface carried over MCP.
2. **Cheapest reliable mechanism wins** (the "action ladder", section 3). Pixels are the last resort, not the default.
3. **Safety lives outside the model.** A deterministic policy engine and a separate watchdog process, not prompt instructions.
4. **Local-first.** Executes on the laptop; only model calls leave it.
5. **Honest feasibility.** PRD §12.1 demands 100%. Some items have no public OS API (per-app volume, Spaces, hotspot on macOS). Each is graded A–D (section 7) so the product is never promised what the OS forbids.

## 1. OpenAI switch: what it changes

| Concern | Decision | Why |
|---|---|---|
| Core API | **Responses API** (stateful, tool-native, structured outputs) | Current OpenAI agent primitive; Chat Completions is legacy for this use |
| Agent loop | **OpenAI Agents SDK (TypeScript)**: agents, handoffs, guardrails, sessions, tracing hooks | Gives handoffs + guardrail hooks without writing a loop; we still own policy and execution |
| Voice | **Realtime API** (speech-to-speech) over WebRTC from the UI; transcription model for dictation fallback | Lowest latency, built-in barge-in and VAD |
| GUI fallback | OpenAI **computer-use tool** (screenshot → action) | Only used at ladder rung T5 |
| Dev work | **Codex CLI as a worker** (`codex exec` / `codex mcp-server`) | Same vendor, already sandboxed, avoids rebuilding a coding agent |
| Embeddings | OpenAI embeddings for tool retrieval + memory | One key |
| Image edits | OpenAI image-edit endpoint only for generative edits; classic edits stay local | Cost, privacy, determinism |
| Model names | **Never hard-coded.** Four aliases in config: `fast`, `reason`, `computer`, `voice` (+ `embed`, `transcribe`) | Search results show the lineup changing every few months (realtime and computer-use model names differ between sources). Aliases are resolved at startup against `/models` and pinned per release |
| Key handling | v1: **BYOK**, stored in OS keychain, never in files, never sent to the model. v2: backend proxy mints **ephemeral Realtime client secrets**; the shipped app holds no long-lived key | Required to be a product, not a script |
| Privacy | `store: false` on Responses; enable org Zero Data Retention; OpenAI-hosted tracing **off by default**, local OpenTelemetry on | Screenshots and file contents are sensitive |
| Provider portability | Thin in-process `ModelGateway` (aliases, retry, budget, redaction, caching, tracing). **No third-party LLM proxy** (LiteLLM/Portkey) in v1 | Local-first; an extra hop adds latency and a trust boundary. Revisit for a team/cloud tier |

## 2. System architecture

```
 ┌──────────────────────── UI SHELL (Tauri 2: Rust + web UI) ───────────────────────┐
 │ tray · command bar · voice orb · live action timeline · confirm sheet · takeover  │
 │ global hotkeys (push-to-talk, KILL) · onboarding/permissions                     │
 └───────────────┬──────────────────────────────────────────────▲───────────────────┘
        WebRTC (audio)│   local IPC (unix socket / JSON-RPC)    │ events (stream)
 ┌───────────────▼──────────────────────────────────────────────┴───────────────────┐
 │                          HARNESS  (Node/TS daemon `omnisd`)                       │
 │  Voice Front-of-House ─► Intent Router ─► Planner ─► Task-Graph Executor          │
 │        (Realtime)         (fast model)    (reason)    (durable state machine)     │
 │  Specialist Agents: System · Files · Browser · Comms · Docs · Media · Dev         │
 │  Tool Retriever (embeddings → ≤15 tools/turn) · Memory · Recipe Library           │
 │  POLICY ENGINE (deterministic) · Taint tracker · Credential broker · Audit ledger │
 │  ModelGateway · Scheduler/Event bus · Verifier                                    │
 └───────────────┬───────────────────────────────────────────────────────────────────┘
                 │  Capability Interface (MCP, stdio; each call = id, args, risk tier, idempotency key)
 ┌───────────────▼───────────────────────────────────────────────────────────────────┐
 │                        TOOL LAYER (replaceable, brain-free)                       │
 │ native-os   │ files-media │ browser │ comms-connectors │ docs-engines │ dev-infra   │
 │ (Swift/Win/ │ (rg, ffmpeg,│ (Playwright│ (Gmail, Graph, │ (ooxml libs, │ (git, gh,  │
 │  Linux      │ vips, 7z,   │  + ext.)   │ Slack, Cal;    │ LibreOffice, │ docker,    │
 │  helpers)   │ pandoc…)    │            │ GUI fallback)  │ pdf libs)    │ cloud CLIs,│
 │             │             │            │                │              │ Codex)     │
 │              ── GUI Automation Service (AX tree, then vision) shared by all ──     │
 └────────────────────────────────────────────────────────────────────────────────────┘
 ┌───────────── WATCHDOG (separate tiny Rust process, own hotkey hook) ───────────────┐
 │ kill switch · process-group reaper · input-lock release · heartbeat on harness     │
 └─────────────────────────────────────────────────────────────────────────────────────┘
 Storage: SQLite (tasks, ledger, memory, recipes) + sqlite-vec · Secrets: OS keychain
```

### 2.1 Layer decisions and tradeoffs

| Decision | Chosen | Rejected | Tradeoff |
|---|---|---|---|
| Shell | **Tauri 2** | Electron, native-per-OS | ~10× smaller, Rust for hotkeys/watchdog/signals, one UI codebase. Cost: WebView differences, fewer ready-made plugins |
| Harness language | **TypeScript (Node)** | Python, Rust | Same language as UI + Agents SDK (TS) + Playwright + MCP SDK. Python has more doc/PDF libs, but those sit behind MCP so it can be used in the tool layer anyway |
| Harness↔tools protocol | **MCP over stdio** | direct imports, REST | Tools become independently testable, swappable, and third-party MCP servers drop in. Cost: serialization overhead (negligible vs. LLM latency) |
| OS access | **Per-OS native helper binary** (Swift on macOS, C#/PowerShell on Windows, D-Bus/CLI on Linux) exposing the *same* capability schema | one cross-platform library | Public OS APIs differ wildly; one schema + three implementations keeps the harness OS-agnostic. Cost: 3× adapter work → **ship macOS first** |
| Process model | harness, each tool server, watchdog = separate processes | single process | Crash isolation and a kill switch that works when the harness hangs |
| State | **SQLite + sqlite-vec** | Postgres, files | Zero-ops, transactional task checkpoints, vector search in one file |
| Cloud | None in v1; optional control plane later (accounts, billing, ephemeral keys, recipe sync, updates) | cloud-first agent | Privacy, offline resilience, no infra. Cost: no cross-device continuity until v2 |

## 3. The Action Ladder (execution selection policy)

Every capability declares which rungs it supports. The executor always tries the lowest available rung and escalates only on failure or absence.

| Rung | Mechanism | Examples | Speed / reliability / cost |
|---|---|---|---|
| T0 | First-party OS API/CLI | `pmset`, `networksetup`, `diskutil`, `mdfind`, `shortcuts run` | fastest, deterministic, free |
| T1 | Official service API / MCP | Gmail API, Graph, Slack Web API, Calendar, GitHub | fast, auth-scoped, auditable |
| T2 | App scripting / file-format engines | AppleScript/JXA, COM, OOXML libs, LibreOffice headless | deterministic, app-version-fragile |
| T3 | Browser DOM via accessibility snapshot | Playwright | good, token-cheap vs screenshots |
| T4 | OS accessibility tree | AXUIElement / UIA / AT-SPI | works for most native apps, no vision cost |
| T5 | Vision computer-use | screenshot → click | universal, slowest, costliest, least reliable, highest risk |

Rule: T5 actions are always rate-limited, always verified by a follow-up observation, and escalate the risk tier by one level.

## 4. Orchestration (the core of "product, not script")

### 4.1 Flow of a request

```
 input (voice|text|schedule|event)
   → 1 Intent Router (fast): single-step? multi-step? ambiguous? unsafe?
        ├ single, low-risk → direct tool call (skip planner; ~1 model round-trip)
        ├ ambiguous        → ask ONE clarifying question (voice or text)
        └ multi-step       → 2
   → 2 Recipe lookup: does a verified recipe match? yes → run recipe (no LLM planning)
   → 3 Planner (reason model): emits a typed TASK GRAPH, not prose:
        node = {capability, args, depends_on, risk_tier, rung_preference,
                precondition, postcondition(verifiable), rollback?}
   → 4 Policy pass over the WHOLE graph before any execution
        (tier every node; collect confirmations; reject out-of-scope nodes)
   → 5 Executor (durable state machine, checkpoint per node in SQLite)
        for each ready node (independent branches run in parallel):
           precondition check → act → OBSERVE → postcondition verify
           ├ pass → next
           ├ fail, retryable → retry (backoff) → escalate rung
           └ fail, not recoverable → re-plan the remaining subgraph only
   → 5b Next steps (ADR-0013): after a run that read something, one call sees the results and either
        answers or adds the steps they make possible (back to 4, at most 4 rounds; private content shape-only)
   → 6 Report: narrated summary + undo handles; ledger sealed
```

### 4.2 Key orchestration decisions

| Decision | Choice | Tradeoff |
|---|---|---|
| Plan representation | **Typed DAG with verifiable postconditions** | More upfront work than ReAct loops, but enables parallelism, resume after crash, per-node policy, and re-planning only the broken part |
| Agent topology | **Manager + domain specialists** (agents-as-tools for focused calls, handoffs for long domain work). Seven specialists matching PRD sections | One mega-agent with 100+ tools degrades tool selection. Specialists keep tool lists small. Cost: handoff latency, so single-step intents bypass the manager |
| Tool exposure | **Tool Retriever**: embed all capability descriptions; per turn surface ≤15 relevant tools (+ always-on core: ask_user, observe, finish) | Prevents context bloat and mis-selection. Risk: retrieval miss → fallback `search_tools` meta-tool |
| Verification | Every action followed by an **observe** step (read-back state: brightness value, file exists, message in sent folder) | +1 cheap call per action; this is what makes autonomy trustworthy |
| Durability | Task state checkpointed per node; daemon restart resumes | Needed for long jobs and "shutdown after render finishes" (UC-SYS-014) |
| Learning | Successful graphs saved as **Recipes** (parameterized, versioned, tied to app versions). Stable recipes replay without planning | Faster, cheaper, deterministic. Risk: stale recipes → postconditions detect drift and fall back to the planner |
| Proactivity | Event bus: calendar start-in-10-min, fs watch, Gmail push, timers → triggers recipes (UC-CMP-001) | Off by default, per-trigger opt-in, always shows a notification before acting |
| Concurrency | Read-only/independent nodes parallel; anything touching GUI focus is serialized through a single **Input Lock** | Two agents fighting over the mouse is the classic failure |
| Human takeover | Any node can raise `needs_human` (2FA, CAPTCHA, hardware token, ambiguity); UI shows live view and "resume" | PRD UC-WEB-009 requires it; avoids brittle CAPTCHA hacks |
| Budgets | Per-task caps: model tokens, wall time, number of T5 actions, number of mutations | Stops runaway loops; shows cost in UI |

## 5. Voice input

Voice is a **front-of-house, not the brain**. The Realtime model handles conversation and exposes exactly three tools to the harness: `delegate(task_text)`, `status(task_id)`, `cancel(task_id)`.

```
 mic → local VAD (Silero) [+ optional local wake word] → WebRTC → Realtime model
   Realtime model: understands, confirms short intents, chats, narrates progress
        └─ delegate("tile chrome left, vscode right") → harness (planner/executor)
   harness events (step done, needs confirm, error) → spoken narration (short)
```

| Decision | Choice | Tradeoff |
|---|---|---|
| Voice model | `gpt-realtime-2.1`, configured behind the `voice` alias (never named in code), reasoning effort `low` | The alias is the only place the model name lives; a model change is a config edit. Low effort keeps replies fast because planning is delegated |
| Brain separation | Realtime model delegates; reasoning/planning stays in text models | Voice model stays fast and cheap; plans are inspectable and loggable. Cost: one extra hop for complex asks |
| Always-listening | **Off by default.** Push-to-talk hotkey; optional local wake word (openWakeWord/Porcupine) with local VAD gating, nothing streamed until triggered | Privacy and cost. Cost: no hands-free by default |
| Transport | **WebRTC** direct from UI to OpenAI using an ephemeral client secret | Lowest latency; harness never relays audio. Needs the v2 key-minting backend, or in v1 BYOK minted locally |
| Barge-in | Native Realtime interruption + harness cancels speech and optionally the task | "Stop" must be both heard and acted on |
| Risky actions by voice | Voice **cannot** approve High-risk actions. The confirm sheet needs a click/keypress; voice may approve Moderate with spoken read-back | Defeats TV/ambient-audio/voice-clone triggering. Cost: one extra tap |
| Dictation / noisy / offline | Fallback: transcription model (batch) + TTS; text bar always available | Resilience |
| Accuracy hacks | Pass an **entity glossary** (app names, contacts, folder names, project names from memory) as session context; read back file paths and recipients before sending | Names are where voice agents fail |
| Narration | Terse: 1 sentence per milestone, silence for routine steps; full detail in timeline | Avoids chatty agent |

### 5.1 Voice personas (selectable speaking styles, female-voice-first)

The assistant's voice is a **persona = base voice + style instructions + pacing profile**. The user picks one in onboarding, can switch by saying "switch to bold", and can set per-context defaults (e.g. soft at night, bold in focus mode).

**How it works (two knobs, both OpenAI-native):**
1. **Base voice**: one of OpenAI's built-in preset voices (Realtime and TTS expose a fixed list; the current roster is read from the API at startup, not hard-coded). Females-sounding presets are shortlisted per persona after an **audition step** (the app plays the same sample line in each candidate voice; the user picks). Selection is by ear because preset names do not map reliably to gender or timbre.
2. **Style steering**: a persona prompt block injected into the Realtime session instructions (and into `instructions` for the TTS fallback model) that controls tone, pace, breathiness, energy, and phrasing. Voice cloning is **not** used.

**Live versus new session.** Style instructions and pace (speed) change live with a `session.update`. A base-voice change needs a new session once the current one has produced audio (the Realtime API cannot change a voice after that); before any audio it also updates live. The new session carries the open voice task ids, so nothing in flight is lost.

| Persona | Delivery spec (goes into style instructions) | Pace / energy | Good for |
|---|---|---|---|
| **Velvet** (sensual) | Low register, warm, slow, intimate, relaxed, slight smile, soft consonants, longer pauses | slow / low | evening, wind-down, narrated summaries |
| **Bold** | Confident, assertive, crisp, decisive, short sentences, no hedging | medium-fast / high | focus mode, status calls, dev tasks |
| **Soft** | Gentle, calm, whispery-quiet, reassuring | slow / low | late night, calls nearby, reminders |
| **Cute** | Bright, playful, bubbly, light giggle-free chirpiness, upward inflection | fast / high | casual chat, timers, fun confirmations |
| **Professional** | Neutral, clear, polished executive-assistant | medium / medium | meetings, work comms |
| **Playful / Witty** | Teasing, quick, dry humor | medium-fast | casual tasks |
| **Calm Coach** | Steady, encouraging, grounded | medium-slow | long jobs, progress narration |
| **Concierge** | Warm hospitality tone, formal courtesy | medium | scheduling, travel |
| **Whisper** | Hushed delivery for quiet environments (library, shared room) | slow / very low | privacy-sensitive moments |
| **Custom** | User writes a one-line style description; validated against the safety rules below | any | power users |

Each persona also has a **text-reply style** (word choice, brevity, emoji off/on) so voice and text feel like one character, and a **speed** and **volume** slider. Personas are data (JSON), shipped in a catalog, so new ones need no code.

**Rules that keep personas from becoming a liability:**
- **Persona changes delivery only, never behavior.** Policy engine, tiers, and confirmations are persona-blind. A flirty or cute voice cannot lower a risk tier or skip a confirm.
- **Clarity override.** Tier-3 confirmations, errors, recipients, file paths, and amounts are spoken in a neutral clear register (persona flavor off for those sentences) so the user cannot misunderstand what they are approving.
- **Warm, not explicit.** "Sensual" means a low, warm, intimate *voice quality*. No sexual content, no sexual roleplay, no romantic dependency design; assistant stays task-focused. This also stays within OpenAI usage policy. Optional content setting "keep it professional" forces Professional anywhere (work profile, screen-sharing, active meeting).
- **Disclosure.** It is always an AI voice; no impersonation of real people or celebrity-sound-alikes. The cloning/"custom voice" route is excluded from v1.
- **Context awareness.** Auto-fallback to Whisper/Soft when other people are likely nearby (headphones off + meeting app active), or to text-only during a screen share. Meeting apps in a call: the assistant is silent and responds via notification text.
- **Latency/cost.** Personas are prompt text, not extra model calls. Realtime session reconfigures live (`session.update`) on switch, no restart.

**Tradeoffs**

| Choice | Chosen | Rejected | Why |
|---|---|---|---|
| Voice source | OpenAI preset voices + instruction steering | Third-party TTS (ElevenLabs etc.), voice cloning | One vendor, one key, native Realtime integration, lowest latency; cloning raises consent/impersonation risk. Cost: fewer unique timbres, steering is probabilistic (same prompt may vary slightly) |
| Persona storage | Local JSON catalog + user overrides | hard-coded | Easy to add/share personas, A/B test |
| Quality control | Audition sample + 👍/👎 "sounds right?" feedback to tune style text | none | Steering quality is subjective; user-in-loop beats guessing |
| Future | Optional pluggable TTS adapter (same persona schema) if a premium voice pack is wanted | | Keeps the door open without v1 complexity |

## 6. Safety and policy engine (PRD §10, deterministic, outside the model)

| Control | Design |
|---|---|
| Risk tiers | Each capability carries metadata `tier ∈ {0 read, 1 reversible, 2 moderate, 3 destructive/irreversible/external}`. **Arguments can raise the tier** (e.g. `rm` with glob, path outside granted roots, `git push --force`, recipients outside org, `docker system prune`, prod AWS profile) |
| Confirmation | Tier 0–1 auto; Tier 2 auto-with-notification or ask depending on user mode; Tier 3 always blocks with a **diff/impact preview** (files list, recipients, branch, resources). Whole-graph preview before run, not node-by-node nagging |
| Reversibility first | Delete → Trash; overwrite → versioned copy; batch rename → undo journal; config edits → backed-up and wrapped in managed marker blocks; git → reflog hints |
| Scoping | File access limited to user-granted roots; shell via **parsed allow/deny policy** (tree-sitter bash), run in process group with timeout; dev tasks in a **git worktree**; `dev.shell.run` runs under a macOS Seatbelt sandbox (writes confined to granted roots, network off unless a tier-3 click allows it; ADR-0012) |
| Prompt-injection defense | Everything from web pages, emails, documents, and tool output is tagged **untrusted (tainted)**. Tainted data may be *read and summarized* but may **not** supply targets/args for Tier ≥2 actions without confirmation. System prompt never trusted as the control |
| Secrets | **Credential broker**: model sees `{{cred:github}}` references; the tool layer injects the real value. Passwords/OTP never enter model context or logs. Backed by Keychain and optional 1Password CLI |
| Egress | Tools declare network use; allowlist of domains for T0/T2 tools; browser has its own profile policy |
| Audit | Append-only, **hash-chained** SQLite ledger: timestamp, node, tool, args (redacted), result digest, rung, tier, approver (user/auto/voice). Exportable. Screenshots stored only when T5 and rotated |
| Kill switch | **Separate Rust watchdog** with its own global hotkey (default `Ctrl+Opt+Shift+.`; PRD's `Ctrl+Shift+Esc` collides with Windows Task Manager, and `Cmd+Opt+Esc` with macOS Force Quit). Kills tool process groups, releases input lock, cancels the Realtime session, marks tasks `aborted`. Also triggers on user physical mouse/keyboard input during T5 (auto-yield). Heartbeat: if harness stops responding, watchdog halts it |
| OS permissions | Guided onboarding for Accessibility, Screen Recording, Automation, Microphone, Full Disk Access, each requested just-in-time with an explanation; feature degrades with a clear message if denied |

## 7. Section-by-section decisions

Feasibility grade: **A** = documented API/CLI; **B** = works via scripting/private API/GUI with caveats; **C** = GUI/vision only, brittle; **D** = not reliably possible. Platform target for v1 = **macOS** (Windows/Linux listed for the schema they must implement).

### 7.1 System & OS control (UC-SYS-001…021) → `native-os` server

| UC | macOS mechanism (primary → fallback) | Win / Linux | Grade | Note / tradeoff |
|---|---|---|---|---|
| 001 Brightness | Built-in: DisplayServices via Swift helper. External: **DDC/CI** (m1ddc-style) | WMI/`SetMonitorBrightness`, DDC / `brightnessctl`, `ddcutil` | B | Private API on built-in; external depends on monitor/dock supporting DDC. Always read current value first (PRD) |
| 002 Night Shift/color temp | CoreBrightness `CBBlueLightClient` (private) → Shortcuts → AX on Settings | Night Light registry/settings; `gammastep`/GNOME `gsettings` | B | Kelvin granularity only where API exposes it |
| 003 Resolution/layout/rotation | **displayplacer**-style via CoreGraphics in helper | `ChangeDisplaySettingsEx`; `xrandr`/`wlr-randr`/`kscreen-doctor` | A | Confirm-with-revert timer (15 s) so a bad mode can't strand the user |
| 004 Volume/mute | `osascript`/CoreAudio | Core Audio endpoint; `wpctl`/`pactl` | A | |
| 005 Per-app audio | No public macOS API. Per-app: app scripting (Spotify/Music volume), browser media element volume via DOM, else **honest "can't"** | WASAPI sessions; `pactl` sink-inputs | D (mac) / A (Win, Linux) | Don't ship a kernel audio driver. Offer optional integration with a third-party mixer if installed |
| 006 Route switching | `SwitchAudioSource`-style via CoreAudio | AudioDeviceCmdlets; `pactl set-default-sink` | A | |
| 007 Mic gain/NS | CoreAudio input volume; voice-isolation modes are user-only | WASAPI / `pactl` | B | Mic modes (Voice Isolation) not scriptable → T4 |
| 008 Wi-Fi | `networksetup`, CoreWLAN (scan) | `netsh` / `nmcli` | A | Passwords from keychain broker |
| 009 Bluetooth | `blueutil` / IOBluetooth helper | WinRT / `bluetoothctl` | B | First-time pairing of unknown devices often needs T4 |
| 010 Hotspot | No CLI on macOS → T4 on System Settings; Shortcuts if available | WinRT tethering; `nmcli` | C (mac) / A | |
| 011 Airplane | macOS has no airplane mode → **composite** (Wi-Fi + BT off, remember prior state) | Radio API / `rfkill` | B | Document as emulation |
| 012 Input tuning | `defaults`, IOKit (pointer accel), keyboard backlight via private API | registry / `libinput`, `xinput` | B | Backlight may need T4 |
| 013 Eject | `diskutil unmount/eject` + `lsof` for blockers | `Eject` API / `udisksctl` | A | Return the blocking-process list (PRD) |
| 014 Power transitions | `pmset`, `shutdown -r +N`, `caffeinate -w PID` for "after render" | `shutdown`; `systemctl` | A | Timed/conditional via harness scheduler, not shell sleep |
| 015 Power profile | `pmset` (Low Power / mode keys) | `powercfg` / `powerprofilesctl` | B | |
| 016 Battery/usage | `pmset -g batt`, `ioreg`, `powermetrics` (needs privilege → ask) | WMI / `upower` | B | Per-process energy needs privileged call; prompt once |
| 017 Diagnostics | `systeminformation` lib + `ps`/`top`/`vm_stat`/`iostat` | same lib | A | LLM gets summarized metrics, never raw dumps |
| 018 App launch/quit | `open -a`, AppleScript quit, `kill` TERM → KILL | `Start-Process`, `taskkill` | A | KILL is Tier 3 |
| 019 Tiling | AX API setPosition/size in helper (Rectangle-style grid math) | Win32 `SetWindowPos`; `wmctrl`/KWin | A | |
| 020 Focus/minimize | AX + NSRunningApplication | Win32 / `wmctrl` | A | |
| 021 Virtual desktops | No public Spaces API → keyboard shortcut synthesis + (opt.) yabai if user has it | `VirtualDesktop` API / `wmctrl` | C (mac) / B | Moving windows across Spaces is the weakest item |

Cross-cutting: all native capabilities are idempotent where possible, return `before`/`after` state, and support `dry_run`.

### 7.2 Files & data (UC-FIL-001…011) → `files-media` server

| Area | Decision | Tradeoff |
|---|---|---|
| Search (001) | **Spotlight `mdfind`** for metadata/names → **ripgrep** + **ripgrep-all** for contents (PDF/DOCX/etc.) → optional local embedding index (Phase 2) for "that file about the Q3 budget". Win: Everything/Windows Search. Linux: plocate | Native indexes are instant; embedding index is optional because it costs disk/CPU. Cloud drives: synced folders are covered natively; non-synced via Drive/OneDrive API |
| CRUD (002) | Node fs + `trash` library; batch ops produce a **manifest → preview → apply → undo journal** | Manifest-first adds a step but makes bulk ops safe |
| Rename (003) | LLM emits a **rule spec** (template, regex, counters, metadata fields), a deterministic engine applies it to thousands of files | The model never touches per-file. Cheap, repeatable, previewable |
| Permissions (004) | `chmod`/ACL via fs; hidden flag `chflags` | Outside granted roots = Tier 3 |
| Archive (005) | libarchive (`bsdtar`) + `7zz`; RAR extract only (RAR creation is proprietary) | Tell user RAR *creation* unsupported |
| Docs convert (006) | **pandoc** + **LibreOffice headless** (DOCX→PDF fidelity) | LibreOffice is heavy (~300 MB) → installed on demand |
| Images (007) | **libvips (sharp)**; ImageMagick fallback | Fast and memory-light |
| A/V (008) | **ffmpeg** (VideoToolbox accel on macOS) | One tool, huge coverage; LLM builds args from a typed schema, not free-form flags |
| Storage (009–011) | `dust`/`gdu` for sizes; cleanup from a **curated allowlist** of cache paths with sizes shown first; duplicates via `fclones`-style size → partial hash → full **BLAKE3/SHA-256** | Never "find junk" with an LLM; only known-safe locations |

### 7.3 Web (UC-WEB-001…009) → `browser` server

| Decision | Choice | Tradeoff |
|---|---|---|
| Two browser modes | (a) **Agent browser**: Playwright (Chromium, persistent agent profile) for autonomous/background work. (b) **User browser bridge**: our Chrome/Edge extension + native messaging, for tasks needing the user's logged-in session, tab groups, pinning (UC-WEB-001/009) | (a) is isolated and reliable but has no user logins. (b) has the sessions but needs an extension install. Tab groups/pins need the `chrome.tabGroups` API, which only an extension can use |
| Perception | **Accessibility snapshot** (roles/names/refs) first; screenshot + vision only for canvas/WebGL/complex widgets | ~5–10× fewer tokens than screenshots and more deterministic |
| Actions | Ref-based clicks, `fill`, `selectOption`, file chooser interception for uploads, download events | Dialogs/date pickers occasionally need T5 |
| Extraction (007) | Readability + HTML→Markdown, then **structured-output** model call with JSON schema → CSV/JSON | Schema-first output beats regex scraping |
| Screenshots (008) | Playwright full-page and element capture → PNG/PDF | |
| Incognito (003) | Fresh isolated context (agent) / incognito window via extension (user) | Safari via AppleScript only (limited) |
| Auth/2FA (009) | Reuse user profile via bridge; **credential broker** for logins; OTP/CAPTCHA/hardware token → `needs_human` takeover | No CAPTCHA solving, no secret exposure |
| Safety | Domain allow/deny lists, payment/purchase pages always Tier 3, all page content tainted | |

### 7.4 Communication (UC-COM-001…009) → `comms-connectors` server

Decision: **API first, GUI last**, via a local **Connector Gateway** abstraction (uniform `send/search/label/react/status` capabilities).

| Channel | Primary | Fallback | Grade |
|---|---|---|---|
| Email | **Gmail API** / **Microsoft Graph** via local OAuth (tokens in keychain); generic IMAP/SMTP | Apple Mail AppleScript; webmail DOM | A |
| Slack | Slack Web API (user token) + official Slack MCP | desktop AX / web DOM | A |
| Teams | Microsoft Graph | web DOM | A |
| WhatsApp | **No official personal-account API** → web/desktop GUI automation | — | C |
| Discord / Telegram | Telegram Bot API/TDLib (user-consented); Discord: bot or GUI only (user-account automation violates ToS) | GUI | B/C |
| Meetings (007) | Calendar parse → **URL scheme handlers** (`zoommtg://`, `msteams://`, Meet via browser) → pre-join via AX/DOM | T5 | B |
| In-call mute/camera/share (008, 009) | App hotkeys/AX buttons with **state read-back**; Meet/Teams-web via DOM | T5 for share picker | B |

Gateway tradeoff: direct OAuth + local MCP servers (**chosen**: tokens and content never touch a third party) vs hosted unified gateways (Composio/Nango/Pipedream: faster long-tail coverage, but they hold tokens and see data). Keep the abstraction so a hosted gateway can be an **opt-in** adapter for the long tail. Outbound sends (email/chat) are Tier 2, with recipient read-back; external/new recipients or attachments from tainted sources raise to Tier 3.

### 7.5 Documents (UC-DOC-001…009) → `docs-engines` server

Core idea: **edit the file format, don't drive the app**, unless a live document is open.

| Area | Decision | Tradeoff |
|---|---|---|
| Word-processing (001/002) | Generate/edit **DOCX via OOXML library**; track-changes and comments via the library's revision APIs. Google Docs via Docs API. Live open document → AppleScript/COM (T2) | File-level is deterministic and fast; it can't edit an unsaved open doc |
| Spreadsheets (003–006) | **ExcelJS/openpyxl** for cells, styles, native formulas, charts; **LibreOffice headless to recalc** and detect `#REF!/#N/A` (PRD) ; Google Sheets via API | Library-only can't evaluate formulas → recalc step required |
| Pivot tables (005) | Excel COM/AppleScript or LibreOffice UNO for true pivots; otherwise compute a static summary table and say so | True pivots aren't writable by most libraries |
| PDF read (007) | Text layer via `pdftotext`/PyMuPDF; **local OCR** (ocrmypdf/Tesseract) first; OpenAI vision only for hard layouts, with user consent for sensitive docs | Local OCR is private/free but weaker on complex tables |
| PDF organize (008) | `qpdf` / pdf-lib | Deterministic; page ranges parsed by a schema |
| PDF forms/sign (009) | AcroForm fill via pdf-lib/pypdf; image-signature overlay. **Cryptographic digital signatures** need user certificate → explicit Tier 3 | Visual stamp ≠ legally binding signature; the product must say so |
| Understanding | Convert any doc to Markdown first (markitdown/pandoc) before the LLM sees it | Consistent, cheaper context |

### 7.6 Media (UC-MED-001…007) → `files-media` + `native-os`

| UC | Decision |
|---|---|
| 001/002 Transport + seek | macOS: per-app **AppleScript** for Spotify/Music/VLC (reliable state, seek, volume); fallback **media-key events**; browser media via DOM (`playbackRate`, `currentTime`). Windows SMTC; Linux MPRIS (`playerctl`). Tradeoff: private MediaRemote gives universal now-playing but is unstable across macOS releases, so not relied upon |
| 003/004 Image edit | **libvips** crop/rotate/filters, deterministic |
| 005 Background removal | **Local first**: Apple Vision foreground-mask (macOS) / ONNX segmentation model; OpenAI image-edit only for complex generative edits with consent. Tradeoff: local = private, free, offline; API = better on hard hair/glass |
| 006 Capture | `screencapture` (mac) / ffmpeg grabbers / PipeWire; clipboard handoff |
| 007 Recording | **ScreenCaptureKit** (screen + system audio + mic) via helper → ffmpeg encode to MP4/WebM. Needs Screen Recording permission; system-audio capture on macOS needs ScreenCaptureKit (no virtual driver) |

### 7.7 Software engineering (UC-DEV-001…018) → `dev-infra` server

Decision: **do not rebuild a coding agent.** A `Dev` specialist uses shell/git/test tools and **delegates code-writing to Codex CLI** (`codex exec` / MCP server) running in a **git worktree**; the harness keeps ownership of plan, policy, git/PR steps, and verification.

| Area | Decision | Tradeoff |
|---|---|---|
| Open IDE (001) | `code`/`idea` CLIs, URL schemes | |
| Search/replace (002) | **ripgrep** + preview diff; atomic multi-file apply | |
| Refactor (003) | **LSP rename** (language servers), **ast-grep**/tree-sitter, jscodeshift for JS/TS — **not LLM text rewriting** | Semantic correctness; needs language server installed |
| Shell (004) | PTY-backed executor, process groups, streaming, timeouts, backgroundable jobs | Policy parses command before running (section 6) |
| Env/PATH (005) | Edits only inside a **managed block** in the shell profile with backup | Reversible, never clobbers user config |
| Runtimes/packages (006–008) | **mise** (versions) + `venv`/`npm`/`pip`/`cargo`; **Homebrew/winget/apt** | System installs = Tier 2, scripts piped from the internet = Tier 3 |
| Git (009–012) | `git` + **`gh`** CLI; `.env`/secrets scan before staging; push never force without Tier 3; conflict resolution = parse hunks → propose → **run tests** to verify → stage | Secret scanner (gitleaks-style) is mandatory pre-commit |
| Tests (013) | Runners with **machine-readable reporters** (jest `--json`, pytest junit-xml) — parse structure, not stdout | |
| Dev servers/ports (014) | `lsof -i`, process-tree kill with ownership check (don't kill system processes) | |
| HTTP (015) | Built-in HTTP tool (not curl shell-outs): typed method/headers/body, redacted auth, response schema summary | Faster and safer than shell |
| Docker/compose (016/017) | **Docker CLI/Compose** for lifecycle; Engine API socket for inspect/log streaming | Prune/rm volumes = Tier 3 |
| Cloud (018) | `aws`/`gcloud`/`az` with `--output json`; **read-only profiles by default**; mutate/prod requires Tier 3 with resource preview | Prevents "check status" tasks from ever deploying |

### 7.8 Utilities (UC-UTL-001…004)

| UC | Decision |
|---|---|
| Calendar/reminders | **EventKit** via helper (covers iCloud + synced Google/Exchange) + Google Calendar/Graph APIs for richer features |
| Timers/alarms | **Harness-owned persisted timers** → notification + sound. Native Clock has no API. Survives restarts. World clock via IANA tz (Intl) |
| Clipboard | pasteboard via helper; history is **opt-in**, ignores concealed/password-manager entries, retention-limited |
| Notifications/DND | Tauri notification plugin (click-actions); Focus/DND via a user-installed **Shortcuts** workflow (`shortcuts run`) because Focus has no public toggle API |

## 8. Composite workflows (PRD §9) as product features

- `UC-CMP-001` meeting prep: **trigger recipe** on the event bus; reads calendar → searches files/mail → builds doc → opens notes → joins at T-0 (join requires armed consent, per meeting).
- `UC-CMP-002` expense audit: demonstrates parallel branches (download receipts) + structured extraction (receipt → JSON schema) + review table shown to the user **before** the email is drafted.
- `UC-CMP-003` media package: ffmpeg graph + browser upload; ends at draft (not publish) by policy.
- `UC-CMP-004` feature→PR and `UC-CMP-005` incident recovery: Dev specialist + Codex worker; auto-merge never; PR creation is Tier 2; production restarts Tier 3.
- Every composite becomes a **Recipe** after first success.

## 9. Quality, evaluation, observability

| Item | Decision |
|---|---|
| Traceability | Matrix: PRD UC-ID → capability → rung(s) → grade → test IDs (extends PRD §11) |
| Tests | **Contract tests** per capability (schema, dry_run, idempotency) · **Golden task suites** per UC (NL phrasing variants × expected graph) · **E2E in disposable macOS VMs** (Tart) with seeded files/mail/calendar fixtures |
| Agent evals | Graph-level scoring: correct capabilities, correct tier, postconditions satisfied, no policy violations, cost/latency. Prompt-injection red-team set (emails/pages with embedded instructions) |
| Metrics | Task success rate by UC, rung usage mix (target: T5 < 10%), confirm-rate, undo-rate, p50/p95 latency, cost per task |
| Observability | Local OpenTelemetry traces + ledger viewer in UI; opt-in anonymized diagnostics |
| Release | Signed/notarized app; staged capability-pack updates (tool servers versioned independently of harness); feature flags per capability |

## 10. Repository layout (feature folders)

```
autogod/
  PRODUCT REQUIREMENT DOCUMENT (PRD).md
  ARCHITECTURE.md                # this document
  apps/shell/                    # Tauri UI + watchdog
  packages/harness/              # router, planner, executor, policy, voice-fof, memory, recipes
  packages/capability-spec/      # typed capability schema (the contract)
  packages/tools/
    native-os/  files-media/  browser/  comms/  docs/  dev-infra/  gui-automation/
  packages/evals/                # golden tasks, injection set, VM runner
```

## 11. Phasing

| Phase | Scope | Exit criterion |
|---|---|---|
| 0 | Contract, harness skeleton, policy engine, ledger, watchdog, text UI | Kill switch + audit demo on a stub tool |
| 1 | macOS: System, Files, Shell/Dev, Utilities (mostly grade A) | ≥ 25 UCs pass golden suites |
| 2 | Browser (both modes), Email/Slack/Calendar APIs, Docs engines | CMP-002 and CMP-004 pass |
| 3 | Voice front-of-house, recipes, proactive triggers, media | CMP-001/003 pass; voice confirm rules enforced |
| 4 | Windows, then Linux adapters against the same schema | Parity on grade-A UCs |
| 5 | Control plane: ephemeral keys, accounts, recipe sync | Managed (non-BYOK) launch |

## 12. Decisions (resolved; full records in `docs/adr/`)

1. **v1 platform = macOS only.** Windows and Linux follow in phase 4 against the same schema. See ADR-0001.
2. **BYOK in v1, managed keys in v2.** Keys stay in the Keychain. See ADR-0001.
3. **Grade C/D items are documented limits, not promises.** Per-app audio on macOS, virtual desktops, hotspot, and WhatsApp are reported as `E_UNSUPPORTED` with an explanation. See ADR-0001.
4. **Model names stay as aliases.** Verify the live model list and Realtime/computer-use availability in T-004 at build time; never hard-code names.

## 13. Verification of this deliverable

- `autogod/ARCHITECTURE.md` exists and covers every PRD section (1–10), with decision + tradeoff per area, plus voice, orchestration, harness/tool separation, and safety.
- Spot-check that every UC-ID in PRD §1–8 appears in a section-7 row (UC-SYS 001–021, FIL 001–011, WEB 001–009, COM 001–009, DOC 001–009, MED 001–007, DEV 001–018, UTL 001–004).
- Review with the user; no code or config is created.

### Sources consulted
- [GPT-Realtime-2.1 model docs](https://developers.openai.com/api/docs/models/gpt-realtime-2.1)
- [Realtime API guide](https://developers.openai.com/api/docs/guides/realtime)
- [Computer use guide](https://developers.openai.com/api/docs/guides/tools-computer-use)
- [OpenAI API changelog](https://developers.openai.com/api/docs/changelog)
- [New tools for building agents (Responses API, Agents SDK)](https://openai.com/index/new-tools-for-building-agents/)

---

