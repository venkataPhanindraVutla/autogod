#![cfg(unix)]

use std::time::{Duration, Instant};

use omnis_helper_proto::{CommandError, CommandOutput, CommandRunner, CommandSpec, FakeRunner, MapEnv, SystemRunner};

fn runner() -> SystemRunner {
    SystemRunner::new(&MapEnv::default().with("HOME", "/home/x").with("AWS_SECRET_ACCESS_KEY", "leak"))
}

#[test]
fn runs_argv_without_a_shell_and_captures_output() {
    let out = runner().run(&CommandSpec::new("/bin/echo", &["a;b", "$HOME", "`x`"])).unwrap();
    assert_eq!(out.stdout, "a;b $HOME `x`\n");
    assert!(out.success());
}

#[test]
fn the_environment_is_scrubbed_to_the_allow_list() {
    let out = runner().run(&CommandSpec::new("/usr/bin/env", &[])).unwrap();
    let lines: Vec<&str> = out.stdout.lines().collect();
    assert!(lines.contains(&"HOME=/home/x"));
    assert!(lines.contains(&"LC_ALL=C"));
    assert!(!out.stdout.contains("AWS_SECRET_ACCESS_KEY"));
}

#[test]
fn stdin_carries_the_secret_and_a_timeout_kills_the_child() {
    let out = runner().run(&CommandSpec::new("/bin/cat", &[]).with_stdin(b"hunter2".to_vec())).unwrap();
    assert_eq!(out.stdout, "hunter2");
    let started = Instant::now();
    let slow = runner().run(&CommandSpec::new("/bin/sleep", &["30"]).with_timeout(Duration::from_millis(100)));
    assert_eq!(slow, Err(CommandError::Timeout));
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn a_program_that_leaves_a_daemon_holding_the_pipes_does_not_hang_the_caller() {
    let started = Instant::now();
    let out = runner().run(&CommandSpec::new("/bin/sh", &["-c", "sleep 5 & echo copied"])).unwrap();
    assert_eq!(out.stdout, "copied\n");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn a_missing_program_is_not_found_and_a_failing_one_keeps_its_status() {
    assert_eq!(runner().run(&CommandSpec::new("/nonexistent/tool", &[])), Err(CommandError::NotFound));
    let out = runner().run(&CommandSpec::new("/bin/sh", &["-c", "echo oops >&2; exit 3"])).unwrap();
    assert_eq!((out.status, out.stderr.as_str()), (3, "oops\n"));
}

#[test]
fn the_fake_runner_scripts_sequences_prefixes_and_records_calls() {
    let fake = FakeRunner::new();
    fake.on_ok("tool get", "1").on_ok("tool get", "2");
    fake.on_prefix("tool set", Ok(CommandOutput::ok("")));
    let run = |args: &[&str]| fake.run(&CommandSpec::new("tool", args));
    assert_eq!(run(&["get"]).unwrap().stdout, "1");
    assert_eq!(run(&["get"]).unwrap().stdout, "2");
    assert_eq!(run(&["get"]).unwrap().stdout, "2");
    assert!(run(&["set", "5"]).unwrap().success());
    assert_eq!(run(&["other"]), Err(CommandError::NotFound));
    assert_eq!(fake.argv_calls().len(), 5);
    assert!(fake.argv_contains("set"));
    assert!(!fake.argv_contains("hunter2"));
}
