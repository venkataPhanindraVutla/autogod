//! A tiny client for the built `omnis-native-helper`: one process, request lines in, reply lines out.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use omnis_helper_proto::contract::{parse_helper_line, Parsed};
use serde_json::{json, Value};

pub const BINARY: &str = env!("CARGO_BIN_EXE_omnis-native-helper");

pub struct Helper {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u32,
}

impl Helper {
    /// The helper gets only the variables given here plus PATH; nothing leaks in from the test process.
    pub fn start(env: &[(&str, &str)]) -> Helper {
        let mut command = Command::new(BINARY);
        command
            .env_clear()
            .env("PATH", "/usr/local/bin:/usr/bin:/bin")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (key, value) in env {
            command.env(key, value);
        }
        let mut child = command.spawn().expect("the helper binary starts");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Helper { child, stdin, stdout, next: 0 }
    }

    pub fn raw(&mut self, line: &str) -> String {
        writeln!(self.stdin, "{line}").unwrap();
        self.stdin.flush().unwrap();
        let mut reply = String::new();
        self.stdout.read_line(&mut reply).unwrap();
        reply.trim_end().to_string()
    }

    pub fn call_with(&mut self, method: &str, params: Value, dry_run: Option<bool>) -> Parsed {
        self.next += 1;
        let id = format!("t{}", self.next);
        let mut body = json!({"id": id, "method": method, "params": params});
        if let Some(flag) = dry_run {
            body["dry_run"] = json!(flag);
        }
        let reply = self.raw(&body.to_string());
        parse_helper_line(&reply, &id).unwrap_or_else(|why| panic!("{why}: {reply}"))
    }

    pub fn call(&mut self, method: &str, params: Value) -> Parsed {
        self.call_with(method, params, None)
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn explanation(parsed: &Parsed) -> String {
    parsed.error.as_ref().map(|(_, text)| text.clone()).unwrap_or_default()
}
