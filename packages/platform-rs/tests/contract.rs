//! Runs `contract.json`, the table T-403's TypeScript layer also passes. Each case injects its own OS,
//! home, environment, uid and user name, so Windows and Linux rows run on any host.
use omnis_platform::{executable_name_for, is_absolute, Os, Platform};
use serde_json::Value;
use std::collections::HashMap;

fn platform(case: &Value, os: Os) -> Platform {
    let env: HashMap<String, String> = case["env"]
        .as_object()
        .map(|m| {
            m.iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
                .collect()
        })
        .unwrap_or_default();
    Platform {
        os,
        home: case["home"].as_str().unwrap_or("").to_string(),
        env,
        tmpdir: case["tmpdir"].as_str().unwrap_or("/tmp").to_string(),
        uid: case["uid"].as_u64().unwrap_or(0) as u32,
        username: case["username"].as_str().unwrap_or("user").to_string(),
    }
}

#[test]
fn every_contract_case_passes() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/contract.json"
    ))
    .unwrap();
    let table: Value = serde_json::from_str(&text).unwrap();
    let cases = table["cases"].as_array().unwrap();
    assert!(cases.len() >= 20, "the table was read");
    for case in cases {
        let os = Os::parse(case["os"].as_str().unwrap()).unwrap();
        let p = platform(case, os);
        let args: Vec<&str> = case["args"]
            .as_array()
            .map(|a| a.iter().map(|v| v.as_str().unwrap()).collect())
            .unwrap_or_default();
        let actual: Value = match case["fn"].as_str().unwrap() {
            "data_dir" => p.data_dir().into(),
            "runtime_dir" => p.runtime_dir().into(),
            "ipc_address" => {
                // The case names the runtime dir for the Unix rows; it is the OMNIS_RUNTIME_DIR override.
                let mut p = p;
                if let Some(runtime) = case["runtime"].as_str() {
                    p.env.insert("OMNIS_RUNTIME_DIR".into(), runtime.into());
                }
                p.ipc_address(args[0]).into()
            }
            "is_absolute" => is_absolute(os, args[0]).into(),
            "executable_name" => executable_name_for(os, args[0]).into(),
            other => panic!("unknown contract function {other}"),
        };
        assert_eq!(actual, case["expect"], "case {case}");
    }
}

#[test]
fn the_token_is_64_hex_characters_and_never_printed() {
    let a = omnis_platform::IpcToken::generate().unwrap();
    let b = omnis_platform::IpcToken::generate().unwrap();
    assert_eq!(a.expose().len(), 64);
    assert!(a.expose().chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(a, b);
    assert!(!format!("{a:?}").contains(a.expose()));
}

#[test]
fn base_env_per_os() {
    let mut env = HashMap::new();
    for key in [
        "SystemRoot",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "PATHEXT",
        "ComSpec",
        "SECRET_TOKEN",
    ] {
        env.insert(key.to_string(), format!("v-{key}"));
    }
    let win = Platform {
        os: Os::Win32,
        home: "C:\\Users\\a".into(),
        env,
        tmpdir: String::new(),
        uid: 0,
        username: "a".into(),
    };
    let keys: Vec<String> = omnis_platform::base_env_for(&win)
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    assert_eq!(
        keys,
        [
            "SystemRoot",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "PATHEXT",
            "ComSpec"
        ]
    );
    let mac = Platform {
        os: Os::Darwin,
        ..win
    };
    assert_eq!(
        omnis_platform::base_env_for(&mac),
        vec![("PATH".to_string(), "/usr/bin:/bin".to_string())]
    );
}

#[test]
fn watchdog_event_name_is_local_and_sanitised() {
    let p = Platform {
        os: Os::Win32,
        home: String::new(),
        env: HashMap::new(),
        tmpdir: String::new(),
        uid: 0,
        username: "Ana M".into(),
    };
    assert_eq!(p.watchdog_event_name(), "Local\\omnis-Ana_M-watchdog-halt");
}

#[cfg(unix)]
#[test]
fn runtime_dir_is_private_and_owned() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("omnis-platform-rt-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::env::set_var("OMNIS_RUNTIME_DIR", &dir);
    let made = omnis_platform::runtime_dir().unwrap();
    std::env::remove_var("OMNIS_RUNTIME_DIR");
    assert_eq!(made, dir);
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    let _ = std::fs::remove_dir_all(&dir);
}
