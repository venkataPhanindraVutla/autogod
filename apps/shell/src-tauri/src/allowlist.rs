//! The only JSON-RPC methods the webview may reach. Everything else is rejected here,
//! before a socket is opened, so a compromised page cannot probe the daemon.

/// `IPC_METHODS` (task, voice, trigger, ledger and diagnostics methods). `allowed-methods.json` is derived from the
/// TypeScript side by a test; `matches_generated_list` below keeps this list identical to it.
pub const ALLOWED_METHODS: &[&str] = &[
    "task.submit",
    "task.answer",
    "task.steer",
    "task.confirm",
    "task.reject",
    "task.resume_human",
    "task.cancel",
    "task.save_recipe",
    "task.status",
    "task.list",
    "voice.session",
    "voice.tool_call",
    "voice.local_config",
    "voice.turn",
    "voice.close",
    "settings.set_api_key",
    "trigger.create",
    "trigger.enable",
    "trigger.disable",
    "trigger.delete",
    "trigger.list",
    "trigger.cancel_fire",
    "ledger.page",
    "ledger.verify",
    "ledger.export",
    "settings.diagnostics",
    "diagnostics.status",
    "diagnostics.export",
];

pub fn is_allowed(method: &str) -> bool {
    ALLOWED_METHODS.contains(&method)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::BTreeSet;

    #[test]
    fn rejects_an_unknown_method() {
        for method in [
            "subscribe",
            "ping",
            "task.delete",
            "voice",
            "voice.",
            "task.submit ",
            "",
            "TASK.SUBMIT",
            "shell.exec",
        ] {
            assert!(!is_allowed(method), "{method:?} must be rejected");
        }
    }

    #[test]
    fn accepts_the_task_api_and_voice_bridge() {
        assert!(is_allowed("task.submit"));
        assert!(is_allowed("task.confirm"));
        assert!(is_allowed("voice.session"));
        assert!(is_allowed("voice.tool_call"));
        assert!(is_allowed("voice.local_config"));
        assert!(is_allowed("voice.turn"));
        assert!(is_allowed("voice.close"));
    }

    #[test]
    fn matches_generated_list() {
        let json: Value = serde_json::from_str(include_str!("../allowed-methods.json")).unwrap();
        let mut expected = BTreeSet::new();
        for key in ["ipc_methods", "extra"] {
            for name in json[key].as_array().unwrap() {
                expected.insert(name.as_str().unwrap().to_string());
            }
        }
        let actual: BTreeSet<String> = ALLOWED_METHODS.iter().map(|m| m.to_string()).collect();
        assert_eq!(
            actual, expected,
            "Rust allowlist drifted from allowed-methods.json (regenerate it from IPC_METHODS)"
        );
    }
}
