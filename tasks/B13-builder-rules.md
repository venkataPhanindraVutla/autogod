# B13 builder rules (local voice, ADR-0009)

Follow `AGENTS.md`, `.cursor/rules/*.mdc` and `tasks/B12-builder-rules.md`; this file wins where they differ.

## Tasks
T-307 and T-308 run in parallel. The contract between them is ADR-0009 appendices A and B. It is integrator-owned: if you need a change, report it and do not make it.

## Toolchain on this machine
- **Hardware and toolchain.** Apple M2, 16 GB, macOS 26.6.2. Node is x86_64 under Rosetta; Command Line Tools are arm64-only.
- **Swift.** Compile only through `swiftc()` in `packages/shared/src/testing/swift.ts`. SwiftPM is broken here (dyld error in `swift-package`), so do not add a `Package.swift` or Swift package dependencies.
- **Rust.** Build with `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk`.
- **Python.** Only through `uv` (`~/.local/bin/uv`, arm64) with an aarch64 interpreter (`uv python list` shows 3.11–3.13). Never use `/usr/bin/python3` or the pyenv interpreter (x86_64). Node code never spawns Python.
- **Full suite.** It must be green (currently 1457 passed). If a test outside your area fails, re-run it alone and report it by exact name.

## Allowed new dependencies
| Task | Packages |
|---|---|
| T-307 | Python dev: `pytest`. Python extra `models`: `mlx-audio`, `parakeet-mlx`, `huggingface_hub`, `numpy`, `soundfile`. Swift: system frameworks only (AVFAudio, Speech). |
| T-308 | None. Use existing Tauri, React and harness dependencies. |

`uv lock` may reach PyPI. Nothing may download model weights, during development or in tests.

## Safety rules
- Tests never touch the real microphone, speakers, network, Keychain, model weights or home directory. Use `OMNIS_VOICE_FAKE=1`, fake helpers and temp dirs.
- Do not run the live bench or any live audio path. The integrator runs it with the owner.
- Persona is never an input to policy, taint, executor, runtime or recipes.
- Voice approval rules are unchanged: never tier 3; tier 2 only with the exact read-back. Neutral segments always use the macOS voice.
- No transcript text, reply text or audio in logs or ledger entries. Lengths and timings only.
- Designed voices are synthetic. No cloning from recordings of people, and no real-person or celebrity names in design prompts.

## Integrator-owned (unchanged, plus)
- Root config, `pnpm-lock.yaml`, `eslint/*`, `packages/capability-spec/src/*`, `Bridge.swift`, `helper-collision.test.ts`, `packages/harness/package.json`, `tasks/STATUS.md`.
- ADR-0009 and `apps/speech-sidecar/models.lock.json` sha256 values.
- Never use `git stash`. Commit on your branch only; do not merge.
