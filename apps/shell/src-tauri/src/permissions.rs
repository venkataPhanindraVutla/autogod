//! Permission status and the System Settings deep links (T-501, ADR-0010).
//!
//! The status comes from the native helper (`OMNIS_NATIVE_HELPER`, alias `OMNIS_MACOS_HELPER`) answering exactly one bridge request,
//! `permissions.probe`, which reads the grants without prompting. The only way the shell ever opens
//! System Settings is `privacy_url`: a closed map from four names to fixed URLs, so no caller-supplied
//! string can reach the opener.
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

/// The four grants the helper probes, in the order the UI lists them.
pub const PERMISSION_NAMES: [&str; 4] = [
    "accessibility",
    "screen_recording",
    "microphone",
    "automation",
];
/// `not_applicable` is how the Windows and Linux helpers report a permission that has no OS equivalent;
/// the UI shows it as "not needed on this system".
const STATES: [&str; 5] = [
    "granted",
    "denied",
    "restricted",
    "not_determined",
    "not_applicable",
];

/// Fixed panes. Nothing else is ever handed to the opener.
pub fn privacy_url(name: &str) -> Option<&'static str> {
    match name {
        "accessibility" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "screen_recording" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        "microphone" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        }
        "automation" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation")
        }
        _ => None,
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct PermissionsStatus {
    pub accessibility: String,
    pub screen_recording: String,
    pub microphone: String,
    pub automation: String,
}

#[derive(Debug, PartialEq)]
pub enum ProbeError {
    HelperMissing,
    Failed(String),
}

impl ProbeError {
    pub fn code(&self) -> &'static str {
        match self {
            ProbeError::HelperMissing => "E_HELPER_MISSING",
            ProbeError::Failed(_) => "E_PROBE_FAILED",
        }
    }
    pub fn message(&self) -> String {
        match self {
            ProbeError::HelperMissing => "the macOS helper is not configured".into(),
            ProbeError::Failed(reason) => reason.clone(),
        }
    }
}

/// The one request the shell sends. It has no `params`: the helper's only parameter is an optional
/// Automation target, and the shell never names one, so nothing here can ask the OS for a grant.
pub fn probe_request() -> String {
    json!({ "id": "permissions-status", "method": "permissions.probe" }).to_string()
}

pub fn parse_probe_response(line: &str) -> Result<PermissionsStatus, ProbeError> {
    let value: Value = serde_json::from_str(line)
        .map_err(|_| ProbeError::Failed("the helper answered with something unreadable".into()))?;
    let result = &value["result"];
    if result["ok"] != Value::Bool(true) {
        return Err(ProbeError::Failed(
            "the helper could not read the permissions".into(),
        ));
    }
    let after = &result["after"];
    let state = |name: &str| -> Result<String, ProbeError> {
        match after[name].as_str() {
            Some(s) if STATES.contains(&s) => Ok(s.to_string()),
            _ => Err(ProbeError::Failed(
                "the helper reported an unknown permission state".into(),
            )),
        }
    };
    Ok(PermissionsStatus {
        accessibility: state("accessibility")?,
        screen_recording: state("screen_recording")?,
        microphone: state("microphone")?,
        automation: state("automation")?,
    })
}

/// Runs the helper for one request and returns its first line. The child gets a clean environment
/// (plus the test fixture path when set) and is killed if it does not answer in time.
pub fn probe(
    helper: &Path,
    fixture: Option<&str>,
    timeout: Duration,
) -> Result<PermissionsStatus, ProbeError> {
    let mut command = Command::new(helper);
    command.env_clear();
    // macOS keeps its empty environment. Windows needs SystemRoot and friends to start a process at all,
    // and the Linux helper needs the session bus address.
    if !cfg!(target_os = "macos") {
        command.envs(omnis_platform::base_env());
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(path) = fixture.filter(|p| !p.is_empty()) {
        command.env("OMNIS_PERMISSION_FIXTURE", path);
    }
    let mut child = command
        .spawn()
        .map_err(|_| ProbeError::Failed("the macOS helper could not start".into()))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = writeln!(stdin, "{}", probe_request());
        // Dropping stdin sends EOF, which ends the helper after its answer.
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ProbeError::Failed("no helper output".into()))?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    let outcome = rx.recv_timeout(timeout);
    let _ = child.kill();
    let _ = child.wait();
    match outcome {
        Ok(line) if !line.trim().is_empty() => parse_probe_response(line.trim()),
        _ => Err(ProbeError::Failed("the macOS helper did not answer".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    const OK: &str = r#"{"id":"x","result":{"ok":true,"dry_run":false,"before":null,"after":{"accessibility":"granted","screen_recording":"denied","microphone":"not_determined","automation":"restricted"},"undo_handle":null}}"#;

    #[cfg(unix)]
    fn script(name: &str, body: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("omnis-perm-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("helper.sh");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn the_deep_link_map_is_closed() {
        for name in PERMISSION_NAMES {
            let url = privacy_url(name).expect(name);
            assert!(
                url.starts_with("x-apple.systempreferences:com.apple.preference.security?Privacy_")
            );
        }
        for bad in [
            "",
            "Accessibility",
            "accessibility ",
            "full_disk",
            "https://example.com",
            "file:///etc/passwd",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
            "../accessibility",
            "microphone\n",
        ] {
            assert_eq!(privacy_url(bad), None, "{bad:?} must be rejected");
        }
    }

    #[test]
    fn the_probe_request_is_the_plain_read_with_no_params() {
        let request: Value = serde_json::from_str(&probe_request()).unwrap();
        assert_eq!(request["method"], "permissions.probe");
        assert!(
            request.get("params").is_none(),
            "no target, nothing to ask for"
        );
        assert!(request.get("dry_run").is_none());
    }

    #[test]
    fn parses_the_four_states() {
        let status = parse_probe_response(OK).unwrap();
        assert_eq!(status.accessibility, "granted");
        assert_eq!(status.screen_recording, "denied");
        assert_eq!(status.microphone, "not_determined");
        assert_eq!(status.automation, "restricted");
    }

    #[test]
    fn rejects_unknown_states_failures_and_garbage() {
        assert!(parse_probe_response(&OK.replace("granted", "maybe")).is_err());
        assert!(parse_probe_response(
            r#"{"id":"x","result":{"ok":false,"error":{"code":"E_UNSUPPORTED","explanation":"x"}}}"#
        )
        .is_err());
        assert!(parse_probe_response(
            r#"{"id":"x","result":{"ok":true,"after":{"accessibility":"granted"}}}"#
        )
        .is_err());
        assert!(parse_probe_response("nope").is_err());
    }

    #[test]
    fn not_applicable_is_a_valid_state() {
        let status = parse_probe_response(&OK.replace("restricted", "not_applicable")).unwrap();
        assert_eq!(status.automation, "not_applicable");
    }

    #[cfg(unix)]
    #[test]
    fn probe_sends_one_request_to_a_fake_helper_and_reads_one_answer() {
        let helper = script(
            "ok",
            &format!(
                "read line\ncase \"$line\" in *permissions.probe*) echo '{OK}';; *) echo '{{}}';; esac"
            ),
        );
        let status = probe(&helper, None, Duration::from_secs(5)).unwrap();
        assert_eq!(status.screen_recording, "denied");
    }

    #[cfg(unix)]
    #[test]
    fn probe_gives_up_on_a_silent_helper_and_on_a_missing_one() {
        let silent = script("silent", "sleep 30");
        let error = probe(&silent, None, Duration::from_millis(200)).unwrap_err();
        assert_eq!(error.code(), "E_PROBE_FAILED");
        assert!(probe(
            Path::new("/nonexistent/helper"),
            None,
            Duration::from_millis(200)
        )
        .is_err());
    }
}
