//! permissions.probe and permissions.require. Linux has no per-app grants like macOS TCC: screen
//! capture goes through the xdg-desktop-portal at the moment of use, and accessibility and the
//! microphone have no process-wide switch. All four answer `not_applicable`, which the UI shows as
//! "not needed on this system". `OMNIS_PERMISSION_FIXTURE` swaps in a state file for tests.

use omnis_helper_proto::{Call, ToolResult};
use serde_json::{json, Map, Value};

use crate::host::Host;

pub const METHODS: &[&str] = &["permissions.probe", "permissions.require"];

const NAMES: [(&str, &str); 4] = [
    ("accessibility", "Accessibility"),
    ("screen_recording", "Screen Recording"),
    ("microphone", "Microphone"),
    ("automation", "Automation"),
];
const STATES: [&str; 5] = ["granted", "denied", "restricted", "not_determined", "not_applicable"];

fn bundle_ok(text: &str) -> bool {
    crate::apps::bundle_ok(text)
}

fn read_states(host: &Host) -> Result<Vec<(&'static str, String)>, String> {
    let fixture = omnis_helper_proto::fixture::load(host.env.as_ref(), "permission")?;
    let mut out = Vec::new();
    for (name, _) in NAMES {
        let state = match &fixture {
            None => "not_applicable".to_string(),
            Some(value) => match value.get(name).and_then(Value::as_str) {
                Some(state) if STATES.contains(&state) => state.to_string(),
                _ => return Err("permission fixture could not be read".to_string()),
            },
        };
        out.push((name, state));
    }
    Ok(out)
}

pub fn handle(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    if call.params.has("target_bundle_id") && !call.params.str("target_bundle_id").is_some_and(bundle_ok) {
        return ToolResult::unsupported(dry, "target_bundle_id is not a bundle id");
    }
    let states = match read_states(host) {
        Ok(states) => states,
        Err(why) => return ToolResult::unsupported(dry, why).with_reason("a permission probe changes nothing"),
    };
    if call.method == "permissions.probe" {
        let mut after = Map::new();
        for (name, state) in &states {
            after.insert((*name).to_string(), json!(state));
        }
        return ToolResult::ok(dry, Value::Null, Value::Object(after), "a permission probe changes nothing");
    }
    let Some((name, label)) = call.params.str("permission").and_then(|p| NAMES.iter().find(|(n, _)| *n == p)) else {
        return ToolResult::unsupported(
            dry,
            "permission must be one of accessibility, screen_recording, microphone, automation",
        );
    };
    let state = states.iter().find(|(n, _)| n == name).map(|(_, s)| s.as_str()).unwrap_or("not_applicable");
    let snapshot = json!({"permission": name, "state": state});
    // There is nothing to grant where a permission does not exist, so `not_applicable` lets the call proceed.
    if state == "granted" || state == "not_applicable" {
        return ToolResult::ok(dry, snapshot.clone(), snapshot, "a permission check changes nothing");
    }
    let phrase = match state {
        "denied" => format!("{label} is denied"),
        "restricted" => format!("{label} is restricted"),
        _ => format!("{label} has not been granted"),
    };
    ToolResult::denied(dry, phrase).with_before(snapshot).with_reason("a permission check changes nothing")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};
    use omnis_helper_proto::MapEnv;

    fn go(t: &TestHost, method: &str, params: &[(&str, &str)]) -> ToolResult {
        call(&|c: &Call| handle(&t.host, c), method, params, false)
    }

    #[test]
    fn probe_answers_not_applicable_for_all_four() {
        let r = go(&TestHost::new(), "permissions.probe", &[]);
        assert_eq!(
            r.after,
            json!({"accessibility": "not_applicable", "screen_recording": "not_applicable", "microphone": "not_applicable", "automation": "not_applicable"})
        );
        assert_eq!(r.undo_unavailable_reason.as_deref(), Some("a permission probe changes nothing"));
    }

    #[test]
    fn require_lets_a_not_applicable_permission_through_and_rejects_unknown_names_and_bad_targets() {
        let t = TestHost::new();
        let r = go(&t, "permissions.require", &[("permission", "screen_recording")]);
        assert!(r.ok);
        assert_eq!(r.after, json!({"permission": "screen_recording", "state": "not_applicable"}));
        assert_eq!(
            explanation(&go(&t, "permissions.require", &[("permission", "camera")])),
            "permission must be one of accessibility, screen_recording, microphone, automation"
        );
        assert_eq!(
            explanation(&go(&t, "permissions.probe", &[("target_bundle_id", "bad id!")])),
            "target_bundle_id is not a bundle id"
        );
        assert!(go(&t, "permissions.probe", &[("target_bundle_id", "org.gnome.Calculator")]).ok);
    }

    #[test]
    fn the_fixture_reproduces_the_swift_cases() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("p.json");
        std::fs::write(&file, r#"{"accessibility":"granted","screen_recording":"denied","microphone":"not_determined","automation":"restricted"}"#).unwrap();
        let t = TestHost::with_env(MapEnv::default().with("OMNIS_PERMISSION_FIXTURE", file.to_str().unwrap()));
        let probe = go(&t, "permissions.probe", &[]);
        assert_eq!(probe.after["microphone"], json!("not_determined"));
        let denied = go(&t, "permissions.require", &[("permission", "screen_recording"), ("note", "sk-shouldnotleak")]);
        assert_eq!((code(&denied), explanation(&denied).as_str()), ("E_DENIED", "Screen Recording is denied"));
        assert_eq!(denied.before, json!({"permission": "screen_recording", "state": "denied"}));
        assert!(!denied.to_value().to_string().contains("sk-shouldnotleak"));
        assert_eq!(
            explanation(&go(&t, "permissions.require", &[("permission", "microphone")])),
            "Microphone has not been granted"
        );
        assert_eq!(
            explanation(&go(&t, "permissions.require", &[("permission", "automation")])),
            "Automation is restricted"
        );
        std::fs::write(&file, r#"{"accessibility":"maybe"}"#).unwrap();
        assert_eq!(explanation(&go(&t, "permissions.probe", &[])), "permission fixture could not be read");
    }
}
