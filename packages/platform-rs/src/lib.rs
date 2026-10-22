//! ADR-0010 platform layer for Rust. Every function that decides a path or an address is a pure function
//! of a `Platform` value, so the shared contract table (`tests/contract.json`) can run all three operating
//! systems on any host. The free functions at the bottom use the real process environment.
//!
//! Results are strings with the target OS's separators: the TypeScript twin returns the same strings.
use std::collections::HashMap;
use std::fmt;
use std::io;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Darwin,
    Linux,
    Win32,
}

impl Os {
    pub fn current() -> Os {
        if cfg!(target_os = "windows") {
            Os::Win32
        } else if cfg!(target_os = "macos") {
            Os::Darwin
        } else {
            Os::Linux
        }
    }

    pub fn parse(name: &str) -> Option<Os> {
        match name {
            "darwin" => Some(Os::Darwin),
            "linux" => Some(Os::Linux),
            "win32" => Some(Os::Win32),
            _ => None,
        }
    }

    fn sep(self) -> char {
        if self == Os::Win32 {
            '\\'
        } else {
            '/'
        }
    }
}

/// Everything the pure functions may look at. `env` replaces the process environment.
#[derive(Debug, Clone)]
pub struct Platform {
    pub os: Os,
    pub home: String,
    pub env: HashMap<String, String>,
    pub tmpdir: String,
    pub uid: u32,
    pub username: String,
}

impl Platform {
    /// The running process. `LOCALAPPDATA` falls back to the OS known folder when the variable is unset.
    pub fn current() -> Platform {
        let mut env: HashMap<String, String> = std::env::vars().collect();
        let os = Os::current();
        let home = dirs::home_dir()
            .map(|p| p.display().to_string())
            .or_else(|| env.get("HOME").cloned())
            .or_else(|| env.get("USERPROFILE").cloned())
            .unwrap_or_default();
        if os == Os::Win32 && !env.contains_key("LOCALAPPDATA") {
            if let Some(dir) = dirs::data_local_dir() {
                env.insert("LOCALAPPDATA".into(), dir.display().to_string());
            }
        }
        let username = ["USERNAME", "USER", "LOGNAME"]
            .iter()
            .find_map(|key| env.get(*key).filter(|v| !v.is_empty()).cloned())
            .unwrap_or_else(|| "user".into());
        Platform {
            os,
            home,
            env,
            tmpdir: std::env::temp_dir().display().to_string(),
            uid: current_uid(),
            username,
        }
    }

    fn var(&self, key: &str) -> Option<&str> {
        self.env
            .get(key)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }

    fn join(&self, base: &str, rest: &str) -> String {
        let sep = self.os.sep();
        let trimmed = base.trim_end_matches(|c| c == sep || (self.os == Os::Win32 && c == '/'));
        format!("{trimmed}{sep}{rest}")
    }

    fn local_app_data(&self) -> String {
        match self.var("LOCALAPPDATA") {
            Some(dir) => dir.to_string(),
            None => self.join(&self.join(&self.home, "AppData"), "Local"),
        }
    }

    /// `OMNIS_DATA_DIR`, else the per-OS default. A relative `XDG_DATA_HOME` is ignored, as the XDG spec says.
    pub fn data_dir(&self) -> String {
        if let Some(dir) = self.var("OMNIS_DATA_DIR") {
            return dir.to_string();
        }
        match self.os {
            Os::Darwin => self.join(&self.home, ".omnis"),
            Os::Linux => match self.var("XDG_DATA_HOME").filter(|d| is_absolute(Os::Linux, d)) {
                Some(dir) => self.join(dir, "omnis"),
                None => self.join(&self.join(&self.join(&self.home, ".local"), "share"), "omnis"),
            },
            Os::Win32 => self.join(&self.local_app_data(), "Omnis"),
        }
    }

    /// `OMNIS_RUNTIME_DIR`, else the per-OS default. Creating it is `runtime_dir()`'s job.
    pub fn runtime_dir(&self) -> String {
        if let Some(dir) = self.var("OMNIS_RUNTIME_DIR") {
            return dir.to_string();
        }
        match self.os {
            Os::Darwin => self.join(&self.tmpdir, "omnis"),
            Os::Linux => match self
                .var("XDG_RUNTIME_DIR")
                .filter(|d| is_absolute(Os::Linux, d))
            {
                Some(dir) => self.join(dir, "omnis"),
                None => format!("/tmp/omnis-{}", self.uid),
            },
            Os::Win32 => self.join(&self.join(&self.local_app_data(), "Omnis"), "run"),
        }
    }

    /// Unix: `<runtime>/<name>.sock`. Windows: `\\.\pipe\omnis-<user>-<name>`.
    pub fn ipc_address(&self, name: &str) -> String {
        match self.os {
            Os::Win32 => format!(r"\\.\pipe\omnis-{}-{}", sanitize_user(&self.username), name),
            _ => format!("{}/{}.sock", self.runtime_dir(), name),
        }
    }

    /// The named event the shell sets and the watchdog waits on (Windows kill switch).
    pub fn watchdog_event_name(&self) -> String {
        format!("Local\\omnis-{}-watchdog-halt", sanitize_user(&self.username))
    }
}

/// Anything outside `[A-Za-z0-9_-]` becomes `_`, one replacement per character.
pub fn sanitize_user(user: &str) -> String {
    user.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The ADR-0010 rule per OS. On Windows a drive letter needs a separator after the colon, and a UNC path
/// needs two leading separators; a root-relative path such as `/Users/x` is not absolute.
pub fn is_absolute(os: Os, path: &str) -> bool {
    match os {
        Os::Win32 => {
            let bytes = path.as_bytes();
            let sep = |b: u8| b == b'\\' || b == b'/';
            let drive = bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && sep(bytes[2]);
            let unc = bytes.len() >= 3 && sep(bytes[0]) && sep(bytes[1]) && !sep(bytes[2]);
            drive || unc
        }
        _ => path.starts_with('/'),
    }
}

pub fn executable_name_for(os: Os, stem: &str) -> String {
    if os == Os::Win32 {
        format!("{stem}.exe")
    } else {
        stem.to_string()
    }
}

/// The environment a child process gets instead of the host's. Nothing secret travels here.
pub fn base_env_for(p: &Platform) -> Vec<(String, String)> {
    let pick = |keys: &[&str]| -> Vec<(String, String)> {
        keys.iter()
            .filter_map(|k| p.var(k).map(|v| ((*k).to_string(), v.to_string())))
            .collect()
    };
    match p.os {
        Os::Darwin => vec![("PATH".into(), "/usr/bin:/bin".into())],
        Os::Linux => {
            let mut env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
            env.push(("HOME".into(), p.home.clone()));
            env.extend(pick(&[
                "XDG_RUNTIME_DIR",
                "DBUS_SESSION_BUS_ADDRESS",
                "DISPLAY",
                "WAYLAND_DISPLAY",
                "LANG",
            ]));
            env
        }
        Os::Win32 => pick(&[
            "SystemRoot",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "PATHEXT",
            "ComSpec",
        ]),
    }
}

// ---- the running process ------------------------------------------------------------------------

pub fn data_dir() -> PathBuf {
    PathBuf::from(Platform::current().data_dir())
}

/// The per-user runtime directory, created if missing. On Unix it is mode 0700 and must belong to the
/// current user; a directory someone else owns is an error, not a fallback.
pub fn runtime_dir() -> io::Result<PathBuf> {
    let dir = PathBuf::from(Platform::current().runtime_dir());
    ensure_private_dir(&dir)?;
    Ok(dir)
}

#[cfg(unix)]
fn ensure_private_dir(dir: &std::path::Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let meta = std::fs::metadata(dir)?;
    if meta.uid() != current_uid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the runtime directory belongs to another user",
        ));
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn ensure_private_dir(dir: &std::path::Path) -> io::Result<()> {
    // %LOCALAPPDATA% is per-user already.
    std::fs::create_dir_all(dir)
}

#[cfg(unix)]
fn current_uid() -> u32 {
    unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

pub fn ipc_address(name: &str) -> String {
    Platform::current().ipc_address(name)
}

pub fn watchdog_event_name() -> String {
    Platform::current().watchdog_event_name()
}

pub fn executable_name(stem: &str) -> String {
    executable_name_for(Os::current(), stem)
}

pub fn base_env() -> Vec<(String, String)> {
    base_env_for(&Platform::current())
}

/// The user's home directory, the one place the Rust side reads it.
pub fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

/// Absolute for the OS this binary runs on, using the standard library's rule.
pub fn is_native_absolute(path: &str) -> bool {
    std::path::Path::new(path).is_absolute()
}

/// True when any path component is `..`.
pub fn has_parent_component(path: &str) -> bool {
    std::path::Path::new(path)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

#[derive(Debug, Clone, Default)]
pub struct KnownFolders {
    pub home: Option<PathBuf>,
    pub desktop: Option<PathBuf>,
    pub documents: Option<PathBuf>,
    pub downloads: Option<PathBuf>,
}

pub fn known_folders() -> KnownFolders {
    KnownFolders {
        home: dirs::home_dir(),
        desktop: dirs::desktop_dir(),
        documents: dirs::document_dir(),
        downloads: dirs::download_dir(),
    }
}

/// The per-launch secret that authenticates the host to the daemon (`OMNIS_IPC_TOKEN`).
/// It has no `Display`, no `Serialize`, and a redacted `Debug`, so it cannot reach the webview by accident.
#[derive(Clone, PartialEq, Eq)]
pub struct IpcToken(String);

impl IpcToken {
    /// 32 random bytes from the OS, hex encoded (64 characters).
    pub fn generate() -> io::Result<IpcToken> {
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).map_err(|e| io::Error::new(io::ErrorKind::Other, e))?;
        Ok(IpcToken(bytes.iter().map(|b| format!("{b:02x}")).collect()))
    }

    pub fn from_string(value: String) -> IpcToken {
        IpcToken(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for IpcToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("IpcToken(<redacted>)")
    }
}
