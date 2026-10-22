//! `omnis-native-helper --pty -- <program> <args...>` on Windows: the program runs under ConPTY
//! (through `portable-pty`) and the helper bridges it to its own stdin and stdout.
//!
//! Framing (ADR-0010; the Unix helpers report the pid on fd 3, Windows has no such descriptor):
//! - stdout line 1: `{"pty_pid":N}`, written right after the spawn, before any terminal output;
//! - the rest of stdout: the terminal output, which ConPTY merges with the child's stderr;
//! - exit code: the child's exit code; 126 when the pseudoconsole could not be set up, 127 when the
//!   program was not found.
//!
//! The argument parsing and the first line are plain functions so they are tested on every host; the
//! ConPTY bridge itself is Windows-only and compile-checked here.

/// `--pty -- <program> <args...>`; `None` when the arguments do not ask for PTY mode.
pub fn pty_invocation(args: &[String]) -> Option<(String, Vec<String>)> {
    if args.len() >= 4 && args[1] == "--pty" && args[2] == "--" {
        Some((args[3].clone(), args[4..].to_vec()))
    } else {
        None
    }
}

/// The first stdout line of a PTY session, with its newline.
pub fn pid_line(pid: u32) -> String {
    format!("{{\"pty_pid\":{pid}}}\n")
}

pub const SETUP_FAILED: i32 = 126;
pub const NOT_FOUND: i32 = 127;

#[cfg(windows)]
pub use conpty::run_pty;

#[cfg(windows)]
mod conpty {
    use std::io::{Read, Write};
    use std::thread;
    use std::time::Duration;

    use portable_pty::{native_pty_system, CommandBuilder, PtySize};

    use super::{pid_line, NOT_FOUND, SETUP_FAILED};

    pub fn run_pty(program: &str, arguments: &[String]) -> i32 {
        let pair = match native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }) {
            Ok(pair) => pair,
            Err(_) => return SETUP_FAILED,
        };
        let mut command = CommandBuilder::new(program);
        command.args(arguments);
        let mut child = match pair.slave.spawn_command(command) {
            Ok(child) => child,
            Err(error) => {
                let text = error.to_string().to_ascii_lowercase();
                let missing = text.contains("not found") || text.contains("cannot find") || text.contains("os error 2");
                return if missing { NOT_FOUND } else { SETUP_FAILED };
            }
        };
        drop(pair.slave);
        let mut stdout = std::io::stdout();
        if stdout.write_all(pid_line(child.process_id().unwrap_or(0)).as_bytes()).is_err() || stdout.flush().is_err() {
            let _ = child.kill();
            return SETUP_FAILED;
        }
        let (Ok(mut reader), Ok(mut writer)) = (pair.master.try_clone_reader(), pair.master.take_writer()) else {
            let _ = child.kill();
            return SETUP_FAILED;
        };
        // Input: the caller's stdin goes to the pseudoconsole. The thread ends when stdin closes
        // or the pseudoconsole is gone; it is never joined, so a quiet stdin cannot hold the exit.
        thread::spawn(move || {
            let mut input = std::io::stdin().lock();
            let mut chunk = [0u8; 4096];
            while let Ok(count) = input.read(&mut chunk) {
                if count == 0 || writer.write_all(&chunk[..count]).is_err() || writer.flush().is_err() {
                    break;
                }
            }
        });
        let pump = thread::spawn(move || {
            let mut out = std::io::stdout();
            let mut chunk = [0u8; 65536];
            while let Ok(count) = reader.read(&mut chunk) {
                if count == 0 || out.write_all(&chunk[..count]).is_err() || out.flush().is_err() {
                    break;
                }
            }
        });
        let status = child.wait();
        // ConPTY only ends the output stream once the pseudoconsole is closed.
        thread::sleep(Duration::from_millis(100));
        drop(pair.master);
        let _ = pump.join();
        match status {
            Ok(status) => status.exit_code() as i32,
            Err(_) => SETUP_FAILED,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn the_pty_flag_needs_the_double_dash_and_a_program() {
        assert_eq!(
            pty_invocation(&args(&["h.exe", "--pty", "--", "bash.exe", "-l", "-c", "echo hi"])),
            Some(("bash.exe".to_string(), args(&["-l", "-c", "echo hi"])))
        );
        assert_eq!(pty_invocation(&args(&["h.exe", "--pty", "--"])), None);
        assert_eq!(pty_invocation(&args(&["h.exe", "--pty", "bash.exe", "x"])), None);
        assert_eq!(pty_invocation(&args(&["h.exe"])), None);
    }

    #[test]
    fn the_first_line_is_the_pid_object() {
        assert_eq!(pid_line(4321), "{\"pty_pid\":4321}\n");
        let value: serde_json::Value = serde_json::from_str(pid_line(7).trim()).unwrap();
        assert_eq!(value["pty_pid"], 7);
    }
}
