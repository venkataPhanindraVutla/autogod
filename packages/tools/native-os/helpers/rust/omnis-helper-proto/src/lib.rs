//! Wire format and plumbing shared by the Omnis native helpers (Linux now, Windows in T-400).
//!
//! The format is the Swift helper's (`helpers/macos-swift/README.md`): one JSON object per line on
//! stdin, one reply line on stdout, `{"id":..,"result":ToolResult}`. This crate must stay free of
//! Unix-only code so the Windows helper can build on it (`cargo check --target
//! x86_64-pc-windows-msvc`).

pub mod bridge;
pub mod command;
pub mod contract;
pub mod env;
pub mod fixture;
pub mod params;
pub mod result;

pub use bridge::{serve, Bridge, Call, Dispatcher, Handler, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES};
pub use command::{CommandError, CommandOutput, CommandRunner, CommandSpec, FakeRunner, SystemRunner};
pub use env::{Environment, MapEnv, ProcessEnv};
pub use params::Params;
pub use result::{ErrorCode, ToolError, ToolResult};
