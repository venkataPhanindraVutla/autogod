//! Host settings and the environment the daemon gets from them. The data dir comes from
//! `omnis_platform::data_dir()` (ADR-0010: `~/.omnis` on macOS, XDG on Linux, `%LOCALAPPDATA%\Omnis` on
//! Windows, `OMNIS_DATA_DIR` overrides), the same default as `omnisd`.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::Path;

pub const MAX_ROOTS: usize = 100;
pub const LAST_ONBOARDING_STEP: u64 = 4;
pub const MAX_PREPARED_VOICES: usize = 32;

/// A persona's prepared reference clip (T-308): where it is and which design prompt it was made from.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PreparedVoice {
    pub ref_voice: String,
    pub hash: String,
}

#[derive(Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct Settings {
    pub roots: Vec<String>,
    pub org_domains: Vec<String>,
    /// `notify` or `ask`; anything else is treated as `notify`, matching the daemon.
    pub tier2_mode: String,
    /// First-run setup finished or skipped (T-501).
    pub onboarded: bool,
    /// Where setup resumes (0 welcome .. 4 permissions overview).
    pub onboarding_step: u8,
    /// The one-time "Omnis listens only while you hold the key" explainer was acknowledged.
    pub mic_explained: bool,
    /// Voice preferences (T-308), moved here from the webview's localStorage so the shell and the
    /// daemon read one source. `None` means "not chosen yet": the UI applies its defaults.
    pub voice_mode: Option<String>,
    pub voice_stt_engine: Option<String>,
    pub voice_strategy: Option<String>,
    pub voice_native_voice: Option<String>,
    pub voice_prepared: Option<BTreeMap<String, PreparedVoice>>,
    /// The one-time move of any old localStorage values has run.
    pub voice_migrated: bool,
}

/// The keys the webview may change. Everything else in `settings.json` is left as it is.
#[derive(Debug, Default, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct SettingsPatch {
    pub roots: Option<Vec<String>>,
    pub onboarded: Option<bool>,
    pub onboarding_step: Option<u64>,
    pub mic_explained: Option<bool>,
    pub voice_mode: Option<String>,
    pub voice_stt_engine: Option<String>,
    pub voice_strategy: Option<String>,
    pub voice_native_voice: Option<String>,
    pub voice_prepared: Option<BTreeMap<String, PreparedVoice>>,
    pub voice_migrated: Option<bool>,
}

fn one_of(value: &str, allowed: &[&str]) -> bool {
    allowed.contains(&value)
}

/// A prepared clip is an absolute `.wav` path (absolute on this OS) without `..` components or control characters.
fn valid_ref_voice(path: &str) -> bool {
    omnis_platform::is_native_absolute(path)
        && path.ends_with(".wav")
        && path.chars().count() <= 1000
        && !path.chars().any(|c| c.is_control())
        && !omnis_platform::has_parent_component(path)
}

fn valid_persona_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 40
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn valid_hash(hash: &str) -> bool {
    !hash.is_empty() && hash.len() <= 128 && hash.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Checks the voice keys of a patch before anything is written.
fn validate_voice(patch: &SettingsPatch) -> Result<(), String> {
    if let Some(mode) = &patch.voice_mode {
        if !one_of(mode, &["dictate", "local", "realtime"]) {
            return Err("unknown voice mode".into());
        }
    }
    if let Some(engine) = &patch.voice_stt_engine {
        if !one_of(engine, &["apple", "parakeet"]) {
            return Err("unknown listening engine".into());
        }
    }
    if let Some(strategy) = &patch.voice_strategy {
        if !one_of(strategy, &["designed", "instruct", "kokoro", "native"]) {
            return Err("unknown persona voice strategy".into());
        }
    }
    if let Some(voice) = &patch.voice_native_voice {
        if voice.chars().count() > 200 || voice.chars().any(|c| c.is_control()) {
            return Err("the system voice id is too long".into());
        }
    }
    if let Some(prepared) = &patch.voice_prepared {
        if prepared.len() > MAX_PREPARED_VOICES {
            return Err("too many prepared voices".into());
        }
        for (id, entry) in prepared {
            if !valid_persona_id(id)
                || !valid_hash(&entry.hash)
                || !valid_ref_voice(&entry.ref_voice)
            {
                return Err("a prepared voice must be an absolute .wav path".into());
            }
        }
    }
    Ok(())
}

/// A granted folder is an absolute path (absolute on this OS, not "starts with /") without `..` components
/// or control characters.
fn valid_root(root: &str) -> bool {
    omnis_platform::is_native_absolute(root)
        && root.chars().count() <= 1000
        && !root.chars().any(|c| c.is_control())
        && !omnis_platform::has_parent_component(root)
}

/// What the voice settings default to when the user has not chosen (`None` in `settings.json`), for the
/// operating system `os` (`std::env::consts::OS`). On macOS the UI's own defaults apply (local mode, Apple
/// listening), so nothing is filled in. On Windows and Linux (ADR-0010 section 9, T-420) dictation (T-028,
/// on-device text only) is the default only when the voice helper and the speech sidecar are installed, and its listening engine is
/// Parakeet (there is no Apple engine); otherwise `realtime`, which needs nothing installed.
pub fn voice_defaults(os: &str, voice_installed: bool) -> Option<(&'static str, &'static str)> {
    if os == "macos" {
        return None;
    }
    Some((if voice_installed { "dictate" } else { "realtime" }, "parakeet"))
}

impl Settings {
    /// Fills only the voice keys the user has not set. Nothing is written to disk, so installing the
    /// voice engine later turns dictate mode on by itself unless the user chose a mode.
    pub fn with_voice_defaults(mut self, os: &str, voice_installed: bool) -> Self {
        if let Some((mode, engine)) = voice_defaults(os, voice_installed) {
            self.voice_mode.get_or_insert_with(|| mode.to_string());
            self.voice_stt_engine.get_or_insert_with(|| engine.to_string());
        }
        self
    }

    /// A missing file is the default; a broken file is an error the host logs, not a silent default
    /// that would drop the user's roots.
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let path = data_dir.join("settings.json");
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                serde_json::from_str(&text).map_err(|e| format!("settings.json is invalid: {e}"))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("settings.json is unreadable: {e}")),
        }
    }

    /// Applies a patch to `settings.json`: validates it, keeps unknown keys, writes through a temp
    /// file and a rename so a crash cannot leave half a file. Returns the settings now on disk.
    pub fn patch(data_dir: &Path, patch: &SettingsPatch) -> Result<Self, String> {
        let path = data_dir.join("settings.json");
        let mut object = match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(map)) => map,
                _ => return Err("settings.json is invalid; fix or remove it first".into()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
            Err(e) => return Err(format!("settings.json is unreadable: {e}")),
        };
        validate_voice(patch)?;
        if let Some(roots) = &patch.roots {
            if roots.len() > MAX_ROOTS || roots.iter().any(|r| !valid_root(r)) {
                return Err("a granted folder must be an absolute path".into());
            }
            let mut unique: Vec<&str> = Vec::new();
            for root in roots {
                if !unique.contains(&root.as_str()) {
                    unique.push(root.as_str());
                }
            }
            object.insert("roots".into(), Value::from(unique));
        }
        if let Some(done) = patch.onboarded {
            object.insert("onboarded".into(), Value::Bool(done));
        }
        if let Some(step) = patch.onboarding_step {
            if step > LAST_ONBOARDING_STEP {
                return Err("unknown onboarding step".into());
            }
            object.insert("onboarding_step".into(), Value::from(step));
        }
        if let Some(explained) = patch.mic_explained {
            object.insert("mic_explained".into(), Value::Bool(explained));
        }
        for (key, value) in [
            ("voice_mode", &patch.voice_mode),
            ("voice_stt_engine", &patch.voice_stt_engine),
            ("voice_strategy", &patch.voice_strategy),
            ("voice_native_voice", &patch.voice_native_voice),
        ] {
            if let Some(value) = value {
                object.insert(key.into(), Value::String(value.clone()));
            }
        }
        if let Some(prepared) = &patch.voice_prepared {
            object.insert(
                "voice_prepared".into(),
                serde_json::to_value(prepared)
                    .map_err(|e| format!("settings could not be written: {e}"))?,
            );
        }
        if let Some(done) = patch.voice_migrated {
            object.insert("voice_migrated".into(), Value::Bool(done));
        }
        let text = serde_json::to_string_pretty(&Value::Object(object))
            .map_err(|e| format!("settings could not be written: {e}"))?;
        let fail = |e: std::io::Error| format!("settings could not be written: {e}");
        std::fs::create_dir_all(data_dir).map_err(fail)?;
        let tmp = data_dir.join("settings.json.tmp");
        std::fs::write(&tmp, text).map_err(fail)?;
        std::fs::rename(&tmp, &path).map_err(fail)?;
        Self::load(data_dir)
    }

    /// `address` is the IPC endpoint (a socket path on Unix, a pipe name on Windows). `token` is the per-launch
    /// secret; it goes to the daemon's environment and nowhere else.
    pub fn daemon_env(
        &self,
        data_dir: &Path,
        address: &str,
        token: &omnis_platform::IpcToken,
    ) -> Vec<(String, String)> {
        vec![
            ("OMNIS_DATA_DIR".into(), data_dir.display().to_string()),
            ("OMNIS_SOCKET".into(), address.to_string()),
            ("OMNIS_IPC_TOKEN".into(), token.expose().to_string()),
            // The host starts the watchdog itself; omnisd must not start a second one.
            ("OMNIS_WATCHDOG_EXTERNAL".into(), "1".into()),
            // A JSON array: a path may hold the separator character (`C:\Users` has a colon).
            (
                "OMNIS_ROOTS".into(),
                serde_json::to_string(&self.roots).unwrap_or_else(|_| "[]".into()),
            ),
            ("OMNIS_ORG_DOMAINS".into(), self.org_domains.join(",")),
            (
                "OMNIS_TIER2_MODE".into(),
                if self.tier2_mode == "ask" {
                    "ask"
                } else {
                    "notify"
                }
                .into(),
            ),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn settings_become_daemon_environment() {
        let settings = Settings {
            roots: vec!["/a".into(), "/b".into()],
            org_domains: vec!["x.com".into(), "y.org".into()],
            tier2_mode: "ask".into(),
            ..Settings::default()
        };
        let token = omnis_platform::IpcToken::from_string("ab".repeat(32));
        let env = settings.daemon_env(Path::new("/d"), "/s.sock", &token);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("OMNIS_ROOTS"), Some(r#"["/a","/b"]"#));
        assert_eq!(get("OMNIS_IPC_TOKEN"), Some("ab".repeat(32).as_str()));
        assert_eq!(get("OMNIS_ORG_DOMAINS"), Some("x.com,y.org"));
        assert_eq!(get("OMNIS_TIER2_MODE"), Some("ask"));
        assert_eq!(get("OMNIS_DATA_DIR"), Some("/d"));
        assert_eq!(get("OMNIS_SOCKET"), Some("/s.sock"));
        assert_eq!(get("OMNIS_WATCHDOG_EXTERNAL"), Some("1"));
        assert_eq!(
            Settings::default()
                .daemon_env(Path::new("/d"), "/s", &token)
                .iter()
                .find(|(k, _)| k == "OMNIS_TIER2_MODE")
                .unwrap()
                .1,
            "notify"
        );
    }

    #[test]
    fn roots_that_contain_separators_survive_as_a_json_array() {
        let settings = Settings {
            roots: vec![r"C:\Users\Ana\Docs".into(), "/a:b".into()],
            ..Settings::default()
        };
        let token = omnis_platform::IpcToken::from_string("t".into());
        let env = settings.daemon_env(Path::new("/d"), "/s", &token);
        let roots = &env.iter().find(|(k, _)| k == "OMNIS_ROOTS").unwrap().1;
        let parsed: Vec<String> = serde_json::from_str(roots).unwrap();
        assert_eq!(parsed, settings.roots);
    }

    #[test]
    fn the_token_is_never_part_of_what_the_webview_reads() {
        let settings = Settings::default();
        let visible = serde_json::to_string(&settings).unwrap();
        assert!(!visible.to_lowercase().contains("token"));
    }

    #[test]
    fn load_reads_a_file_and_defaults_when_missing() {
        let dir = std::env::temp_dir().join(format!("omnis-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::fs::remove_file(dir.join("settings.json"));
        assert_eq!(Settings::load(&dir).unwrap(), Settings::default());
        std::fs::write(
            dir.join("settings.json"),
            r#"{"roots":["/r"],"tier2_mode":"ask"}"#,
        )
        .unwrap();
        assert_eq!(Settings::load(&dir).unwrap().roots, vec!["/r".to_string()]);
        std::fs::write(dir.join("settings.json"), "{nope").unwrap();
        assert!(Settings::load(&dir).is_err());
    }

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("omnis-settings-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_fresh_data_dir_is_not_onboarded() {
        let settings = Settings::load(&temp("fresh")).unwrap();
        assert!(!settings.onboarded);
        assert_eq!(settings.onboarding_step, 0);
        assert!(!settings.mic_explained);
    }

    #[test]
    fn patch_persists_flags_and_keeps_unknown_keys() {
        let dir = temp("patch");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.json"),
            r#"{"tier2_mode":"ask","future":{"a":1}}"#,
        )
        .unwrap();
        let after = Settings::patch(
            &dir,
            &SettingsPatch {
                onboarded: Some(true),
                onboarding_step: Some(3),
                mic_explained: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(after.onboarded && after.mic_explained);
        assert_eq!(after.onboarding_step, 3);
        assert_eq!(after.tier2_mode, "ask");
        let raw: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(raw["future"]["a"], 1);
        assert!(!dir.join("settings.json.tmp").exists());
    }

    #[test]
    fn patch_validates_roots_and_dedupes() {
        let dir = temp("roots");
        let ok = SettingsPatch {
            roots: Some(vec![
                "/Users/a/Docs".into(),
                "/Users/a/Docs".into(),
                "/tmp/x".into(),
            ]),
            ..Default::default()
        };
        assert_eq!(
            Settings::patch(&dir, &ok).unwrap().roots,
            vec!["/Users/a/Docs".to_string(), "/tmp/x".to_string()]
        );
        for bad in ["relative/path", "/a/../b", "", "/a\u{0}b", "~/x"] {
            let patch = SettingsPatch {
                roots: Some(vec![bad.to_string()]),
                ..Default::default()
            };
            assert!(Settings::patch(&dir, &patch).is_err(), "{bad:?}");
        }
        assert_eq!(
            Settings::load(&dir).unwrap().roots.len(),
            2,
            "a rejected patch changes nothing"
        );
        let step = SettingsPatch {
            onboarding_step: Some(9),
            ..Default::default()
        };
        assert!(Settings::patch(&dir, &step).is_err());
    }

    #[test]
    fn patch_refuses_to_overwrite_a_broken_file() {
        let dir = temp("broken");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("settings.json"), "{nope").unwrap();
        let patch = SettingsPatch {
            onboarded: Some(true),
            ..Default::default()
        };
        assert!(Settings::patch(&dir, &patch).is_err());
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            "{nope"
        );
    }

    #[test]
    fn the_webview_cannot_patch_other_keys() {
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"tier2_mode":"notify"}"#).is_err());
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"org_domains":["x"]}"#).is_err());
    }

    fn voice_patch() -> SettingsPatch {
        SettingsPatch {
            voice_mode: Some("realtime".into()),
            voice_stt_engine: Some("parakeet".into()),
            voice_strategy: Some("kokoro".into()),
            voice_native_voice: Some("com.apple.voice.premium.en-US.Zoe".into()),
            voice_prepared: Some(BTreeMap::from([(
                "velvet".to_string(),
                PreparedVoice {
                    ref_voice: "/Users/a/.omnis/voices/velvet.wav".into(),
                    hash: "abc123".into(),
                },
            )])),
            voice_migrated: Some(true),
            ..Default::default()
        }
    }

    #[test]
    fn voice_keys_persist_and_other_keys_survive() {
        let dir = temp("voice");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.json"),
            r#"{"tier2_mode":"ask","roots":["/r"]}"#,
        )
        .unwrap();
        let after = Settings::patch(&dir, &voice_patch()).unwrap();
        assert_eq!(after.voice_mode.as_deref(), Some("realtime"));
        assert_eq!(after.voice_stt_engine.as_deref(), Some("parakeet"));
        assert_eq!(after.voice_strategy.as_deref(), Some("kokoro"));
        assert!(after.voice_migrated);
        assert_eq!(after.voice_prepared.unwrap()["velvet"].hash, "abc123");
        assert_eq!(after.tier2_mode, "ask");
        assert_eq!(after.roots, vec!["/r".to_string()]);
        let fresh = Settings::load(&temp("voice-fresh")).unwrap();
        assert!(fresh.voice_mode.is_none() && !fresh.voice_migrated);
    }

    #[test]
    fn voice_defaults_depend_on_the_os_and_on_the_installed_engine() {
        assert_eq!(voice_defaults("macos", true), None);
        assert_eq!(voice_defaults("macos", false), None);
        for os in ["windows", "linux"] {
            assert_eq!(voice_defaults(os, true), Some(("dictate", "parakeet")));
            assert_eq!(voice_defaults(os, false), Some(("realtime", "parakeet")));
        }
        let fresh = || Settings::load(&temp("voice-defaults-fresh")).unwrap();
        assert!(fresh().with_voice_defaults("macos", true).voice_mode.is_none());
        let linux = fresh().with_voice_defaults("linux", false);
        assert_eq!(linux.voice_mode.as_deref(), Some("realtime"));
        assert_eq!(linux.voice_stt_engine.as_deref(), Some("parakeet"));
        assert_eq!(fresh().with_voice_defaults("windows", true).voice_mode.as_deref(), Some("dictate"));
        // A choice the user made is never overridden, and asking for defaults writes nothing.
        let dir = temp("voice-defaults-chosen");
        let patch = SettingsPatch {
            voice_mode: Some("local".into()),
            voice_stt_engine: Some("apple".into()),
            ..Default::default()
        };
        let kept = Settings::patch(&dir, &patch).unwrap().with_voice_defaults("linux", false);
        assert_eq!((kept.voice_mode.as_deref(), kept.voice_stt_engine.as_deref()), (Some("local"), Some("apple")));
        assert!(!temp("voice-defaults-fresh").join("settings.json").exists());
    }

    #[test]
    fn voice_keys_are_validated_and_a_rejected_patch_changes_nothing() {
        let dir = temp("voice-bad");
        Settings::patch(&dir, &voice_patch()).unwrap();
        let bad = |patch: SettingsPatch| assert!(Settings::patch(&dir, &patch).is_err());
        for mode in ["", "cloud", "Local", "Dictate"] {
            bad(SettingsPatch {
                voice_mode: Some(mode.into()),
                ..Default::default()
            });
        }
        // `dictate` is a valid mode (T-028); the loop above still rejects anything else.
        let ok = Settings::patch(
            &dir,
            &SettingsPatch {
                voice_mode: Some("dictate".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ok.voice_mode.as_deref(), Some("dictate"));
        Settings::patch(&dir, &voice_patch()).unwrap();
        for engine in ["", "whisper"] {
            bad(SettingsPatch {
                voice_stt_engine: Some(engine.into()),
                ..Default::default()
            });
        }
        for strategy in ["", "clone", "Native"] {
            bad(SettingsPatch {
                voice_strategy: Some(strategy.into()),
                ..Default::default()
            });
        }
        bad(SettingsPatch {
            voice_native_voice: Some("x".repeat(201)),
            ..Default::default()
        });
        bad(SettingsPatch {
            voice_native_voice: Some("a\u{0}b".into()),
            ..Default::default()
        });
        let ok = SettingsPatch {
            voice_native_voice: Some("x".repeat(200)),
            ..Default::default()
        };
        assert!(Settings::patch(&dir, &ok).is_ok());
        for path in [
            "relative.wav",
            "/a/../b.wav",
            "/a/b.mp3",
            "/a/b",
            "/a\u{0}b.wav",
            "~/b.wav",
        ] {
            let prepared = BTreeMap::from([(
                "velvet".to_string(),
                PreparedVoice {
                    ref_voice: path.into(),
                    hash: "h".into(),
                },
            )]);
            bad(SettingsPatch {
                voice_prepared: Some(prepared),
                ..Default::default()
            });
        }
        let odd_id = BTreeMap::from([(
            "../x".to_string(),
            PreparedVoice {
                ref_voice: "/a/b.wav".into(),
                hash: "h".into(),
            },
        )]);
        bad(SettingsPatch {
            voice_prepared: Some(odd_id),
            ..Default::default()
        });
        let odd_hash = BTreeMap::from([(
            "velvet".to_string(),
            PreparedVoice {
                ref_voice: "/a/b.wav".into(),
                hash: "a b".into(),
            },
        )]);
        bad(SettingsPatch {
            voice_prepared: Some(odd_hash),
            ..Default::default()
        });
        let loaded = Settings::load(&dir).unwrap();
        assert_eq!(loaded.voice_mode.as_deref(), Some("realtime"));
        assert_eq!(
            loaded.voice_prepared.unwrap()["velvet"].ref_voice,
            "/Users/a/.omnis/voices/velvet.wav"
        );
    }

    #[test]
    fn the_webview_patch_accepts_voice_keys_only_with_valid_shapes() {
        let ok = r#"{"voice_mode":"local","voice_prepared":{"velvet":{"ref_voice":"/a.wav","hash":"h"}}}"#;
        assert!(serde_json::from_str::<SettingsPatch>(ok).is_ok());
        let extra = r#"{"voice_prepared":{"velvet":{"ref_voice":"/a.wav","hash":"h","x":1}}}"#;
        assert!(serde_json::from_str::<SettingsPatch>(extra).is_err());
        assert!(serde_json::from_str::<SettingsPatch>(r#"{"voice_approval":"voice"}"#).is_err());
    }
}
