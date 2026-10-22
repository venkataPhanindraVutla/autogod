# Phase 4 — Windows and Linux

Same capability schema, new adapters.

## Phase gate

Grade-A golden tasks pass on Windows and Linux.

Gate is passed only when Claude has reviewed the demo and the eval run output. Next phase's tasks stay Blocked until then.

## Tasks (ADR-0010, `tasks/B15-builder-rules.md`)

**Wave A**
- [T-403 TypeScript platform layer, IPC token, portable paths](T-403-ts-platform-layer.md)
- [T-404 Rust host portability (shell and watchdog)](T-404-rust-host-portability.md)
- [T-410 Rust helper workspace and Linux helper](T-410-linux-helper-and-system-capabilities.md)

**Wave B** (briefs updated after wave A)
- [T-405 native-os server cross-platform wiring](T-405-native-os-server-wiring.md)
- [T-400 Windows helper](T-400-windows-helper-scaffold-and-system-capabilities.md)
- [T-411 Linux tool adapters](T-411-linux-parity.md)
- [T-401 Windows tool adapters](T-401-windows-files-and-dev-parity.md)
- [T-402 Windows browser, comms and docs](T-402-windows-browser-comms-and-docs-parity.md)

**Wave C**
- [T-406 Phase-4 evals and gate-4 report](T-406-phase-4-evals-and-gate.md)
- [T-420 Cross-platform local voice](T-420-cross-platform-local-voice.md)
