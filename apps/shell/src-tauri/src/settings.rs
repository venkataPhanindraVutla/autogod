//! Host settings and the environment the daemon gets from them. The data dir is `~/.omnis`
//! (override `OMNIS_DATA_DIR`), the same default as `omnisd`.
use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Settings {
    pub roots: Vec<String>,
    pub org_domains: Vec<String>,
    /// `notify` or `ask`; anything else is treated as `notify`, matching the daemon.
    pub tier2_mode: String,
}

pub fn data_dir(env_override: Option<&str>, home: Option<&str>) -> PathBuf {
    match (env_override, home) {
        (Some(dir), _) if !dir.is_empty() => PathBuf::from(dir),
        (_, Some(home)) => Path::new(home).join(".omnis"),
        _ => PathBuf::from(".omnis"),
    }
}

impl Settings {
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

    pub fn daemon_env(&self, data_dir: &Path, socket: &Path) -> Vec<(String, String)> {
        vec![
            ("OMNIS_DATA_DIR".into(), data_dir.display().to_string()),
            ("OMNIS_SOCKET".into(), socket.display().to_string()),
            // The host starts the watchdog itself; omnisd must not start a second one.
            ("OMNIS_WATCHDOG_EXTERNAL".into(), "1".into()),
            ("OMNIS_ROOTS".into(), self.roots.join(":")),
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

    #[test]
    fn data_dir_defaults_to_home_dot_omnis_and_honours_the_override() {
        assert_eq!(
            data_dir(None, Some("/Users/a")),
            PathBuf::from("/Users/a/.omnis")
        );
        assert_eq!(
            data_dir(Some("/tmp/x"), Some("/Users/a")),
            PathBuf::from("/tmp/x")
        );
        assert_eq!(
            data_dir(Some(""), Some("/Users/a")),
            PathBuf::from("/Users/a/.omnis")
        );
    }

    #[test]
    fn settings_become_daemon_environment() {
        let settings = Settings {
            roots: vec!["/a".into(), "/b".into()],
            org_domains: vec!["x.com".into(), "y.org".into()],
            tier2_mode: "ask".into(),
        };
        let env = settings.daemon_env(Path::new("/d"), Path::new("/s.sock"));
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("OMNIS_ROOTS"), Some("/a:/b"));
        assert_eq!(get("OMNIS_ORG_DOMAINS"), Some("x.com,y.org"));
        assert_eq!(get("OMNIS_TIER2_MODE"), Some("ask"));
        assert_eq!(get("OMNIS_DATA_DIR"), Some("/d"));
        assert_eq!(get("OMNIS_SOCKET"), Some("/s.sock"));
        assert_eq!(get("OMNIS_WATCHDOG_EXTERNAL"), Some("1"));
        assert_eq!(
            Settings::default()
                .daemon_env(Path::new("/d"), Path::new("/s"))
                .iter()
                .find(|(k, _)| k == "OMNIS_TIER2_MODE")
                .unwrap()
                .1,
            "notify"
        );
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
}
