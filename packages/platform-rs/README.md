# `packages/platform-rs` (`omnis-platform`)

**Responsibility:** the Rust side of the ADR-0010 platform layer. Directories, IPC address, absolute-path rule, known folders, child base env, executable names and the per-launch IPC token. Used by the shell, the watchdog and the Rust helpers.

**Owning tasks:** T-404 (this crate), T-403 (the TypeScript twin in `@omnis/shared/platform`).

`tests/contract.json` is the table both sides must pass. It is integrator-owned. `tests/contract.rs` runs every case against an injected `Platform`, so the Linux and Windows rows run on macOS too.

```bash
export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk   # this machine only
cargo test --manifest-path packages/platform-rs/Cargo.toml
cargo check --manifest-path packages/platform-rs/Cargo.toml --target x86_64-pc-windows-msvc
```
