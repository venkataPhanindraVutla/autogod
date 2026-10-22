//! `omnis-native-helper --pty -- <program> <args...>`: the PTY bridge the dev shell uses, with the
//! framing of the Swift helper's `Pty.swift`:
//!
//! - fd 1: the child's stdout and terminal output, read from the pty master;
//! - fd 2: the child's stderr, passed through as the original pipe (kept apart from stdout);
//! - fd 3: one line, the child's pid, written right after the spawn;
//! - exit: the child's status, or 128 + signal; 126 when the pty could not be set up, 127 when the
//!   program was not found.
//!
//! The child is a session leader whose stdin and stdout are the pty slave but which has no
//! controlling terminal (no `TIOCSCTTY`), exactly like the Swift bridge: with one, the shell exiting
//! or the master closing would SIGHUP a backgrounded child that the drain-grace contract keeps alive.
//! The executor kills the whole group with `kill(-pid)`.
//!
//! `portable-pty` is not used here: it gives the child the slave as stderr too, which the framing
//! forbids. `nix` provides `openpty`; `std::process` does the rest.

use std::io::Write;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, Stdio};

use nix::fcntl::{fcntl, FcntlArg, FdFlag};
use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
use nix::pty::openpty;
use nix::unistd::{close, read, setsid};

/// `--pty -- <program> <args...>`; `None` when the arguments do not ask for PTY mode.
pub fn pty_invocation(args: &[String]) -> Option<(String, Vec<String>)> {
    if args.len() >= 4 && args[1] == "--pty" && args[2] == "--" {
        Some((args[3].clone(), args[4..].to_vec()))
    } else {
        None
    }
}

fn cloexec(fd: &impl AsFd) {
    let _ = fcntl(fd.as_fd(), FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC));
}

/// Copies whatever the master has queued to `out`. `wait` is the poll timeout; zero drains without
/// blocking. `false` once the master reports end of file or an error.
fn pump(master: &OwnedFd, wait_ms: u16, out: &mut dyn Write) -> bool {
    let mut buffer = [0u8; 65536];
    loop {
        let mut fds = [PollFd::new(master.as_fd(), PollFlags::POLLIN)];
        match poll(&mut fds, PollTimeout::from(wait_ms)) {
            Ok(0) => return true,
            Ok(_) => {}
            Err(nix::errno::Errno::EINTR) => continue,
            Err(_) => return false,
        }
        match read(master, &mut buffer) {
            Ok(0) => return false,
            Ok(count) => {
                if out.write_all(&buffer[..count]).is_err() || out.flush().is_err() {
                    return false;
                }
            }
            Err(nix::errno::Errno::EINTR) => continue,
            // EIO is how Linux reports "every slave is closed".
            Err(_) => return false,
        }
    }
}

/// The testable core: `out` takes the pty output, `pid_sink` the pid line.
pub fn run_pty_with(program: &str, arguments: &[String], out: &mut dyn Write, pid_sink: Option<&mut dyn Write>) -> i32 {
    let Ok(pty) = openpty(None, None) else { return 126 };
    cloexec(&pty.master);
    cloexec(&pty.slave);
    let (Ok(stdin_fd), Ok(stdout_fd)) = (pty.slave.try_clone(), pty.slave.try_clone()) else { return 126 };
    let mut command = Command::new(program);
    command.args(arguments).stdin(Stdio::from(stdin_fd)).stdout(Stdio::from(stdout_fd)).stderr(Stdio::inherit());
    // SAFETY: only async-signal-safe calls (setsid, close) run between fork and exec.
    unsafe {
        command.pre_exec(|| {
            let _ = setsid();
            // The executor's pid pipe must not leak into the child.
            let _ = close(3);
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return if error.kind() == std::io::ErrorKind::NotFound { 127 } else { 126 },
    };
    // `command` still holds the slave dups; drop them so only `pty.slave` keeps the pty open.
    drop(command);
    if let Some(sink) = pid_sink {
        let _ = writeln!(sink, "{}", child.id());
        let _ = sink.flush();
    }
    // The slave stays open here until the child has exited and the master is drained: a kernel may
    // discard output still queued in the pty when the last slave fd closes, and holding it also
    // means a backgrounded grandchild that inherited the slave cannot outlive this process silently.
    let status = loop {
        let _ = pump(&pty.master, 20, out);
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
    };
    let _ = pump(&pty.master, 0, out);
    drop(pty.slave);
    let Some(status) = status else { return 126 };
    match status.signal() {
        Some(signal) => 128 + signal,
        None => status.code().unwrap_or(0),
    }
}

/// The real invocation: pty output to stdout, the pid line to fd 3 (closed afterwards).
pub fn run_pty(program: &str, arguments: &[String]) -> i32 {
    let mut stdout = std::io::stdout().lock();
    // SAFETY: fd 3 is the executor's pid pipe if it was passed; `BorrowedFd` is only used for this write.
    let pid_fd = unsafe { BorrowedFd::borrow_raw(3) };
    let has_pid_pipe = nix::fcntl::fcntl(pid_fd, FcntlArg::F_GETFD).is_ok();
    let mut pid_writer = has_pid_pipe.then_some(FdWriter(3));
    let code = run_pty_with(program, arguments, &mut stdout, pid_writer.as_mut().map(|w| w as &mut dyn Write));
    if has_pid_pipe {
        let _ = close(3);
    }
    code
}

struct FdWriter(i32);

impl Write for FdWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        // SAFETY: the descriptor outlives this writer (it is closed by `run_pty` afterwards).
        nix::unistd::write(unsafe { BorrowedFd::borrow_raw(self.0) }, bytes).map_err(std::io::Error::from)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(program: &str, args: &[&str]) -> (i32, String, String) {
        let mut out = Vec::new();
        let mut pid = Vec::new();
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let code = run_pty_with(program, &args, &mut out, Some(&mut pid));
        (code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&pid).into_owned())
    }

    #[test]
    fn the_invocation_needs_the_double_dash() {
        let v = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            pty_invocation(&v(&["h", "--pty", "--", "bash", "-c", "x"])),
            Some(("bash".into(), v(&["-c", "x"])))
        );
        assert_eq!(pty_invocation(&v(&["h", "--pty", "bash"])), None);
        assert_eq!(pty_invocation(&v(&["h", "--pty", "--"])), None);
    }

    #[test]
    fn output_comes_through_the_terminal_and_the_pid_line_names_the_child() {
        let (code, out, pid) = run("/bin/sh", &["-c", "echo hello; echo world"]);
        assert_eq!(code, 0);
        // A tty turns \n into \r\n, which is the framing the executor expects.
        assert_eq!(out, "hello\r\nworld\r\n");
        assert!(pid.trim().parse::<u32>().unwrap() > 1);
    }

    #[test]
    fn the_child_is_a_session_leader_without_a_controlling_terminal() {
        let (code, out, pid) =
            run("/bin/sh", &["-c", "echo $$; ps -o pid=,sid= -p $$ 2>/dev/null; test -t 0 && echo tty0"]);
        assert_eq!(code, 0);
        let own: u32 = out.lines().next().unwrap().trim().parse().unwrap();
        assert_eq!(own.to_string(), pid.trim());
        assert!(out.contains("tty0"), "stdin is the pty slave: {out}");
        let sid_line = out.lines().nth(1).unwrap_or("").split_whitespace().collect::<Vec<_>>();
        if sid_line.len() == 2 {
            assert_eq!(sid_line[0], sid_line[1], "setsid made the child its own session leader");
        }
    }

    #[test]
    fn exit_codes_follow_the_swift_framing() {
        assert_eq!(run("/bin/sh", &["-c", "exit 7"]).0, 7);
        assert_eq!(run("/bin/sh", &["-c", "kill -9 $$"]).0, 137);
        assert_eq!(run("/nonexistent/program", &[]).0, 127);
    }

    #[test]
    fn a_fast_command_loses_none_of_its_output() {
        let (_, out, _) = run("/bin/sh", &["-c", "i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done"]);
        assert!(out.contains("line0\r\n") && out.contains("line1999\r\n"));
        assert_eq!(out.matches("\r\n").count(), 2000);
    }
}
