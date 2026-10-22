//! "Export" reveals the file the daemon wrote, in the platform's file manager. This is a fixed command: the webview cannot pass a
//! program or arguments, only a path, and the path must be a regular export file the daemon produced under
//! `<data dir>/exports` (`ledger-*.jsonl` or `diagnostics-*.jsonl`). Anything else is refused.
use std::path::{Path, PathBuf};

pub struct ExportsRoot(pub PathBuf);

fn is_export_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return false;
    };
    let Some(rest) = stem
        .strip_prefix("ledger-")
        .or_else(|| stem.strip_prefix("diagnostics-"))
    else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric())
}

/// The canonical path of an export file under `root`, or a fixed reason. Symlinks and `..` are resolved
/// before the containment check.
pub fn validate(root: &Path, requested: &str) -> Result<PathBuf, &'static str> {
    let root = root
        .canonicalize()
        .map_err(|_| "there is no export folder yet")?;
    // A relative path would resolve against the host's working directory, never against the export folder.
    if !Path::new(requested).is_absolute() {
        return Err("that export file does not exist");
    }
    let file = Path::new(requested)
        .canonicalize()
        .map_err(|_| "that export file does not exist")?;
    if file.parent() != Some(root.as_path()) {
        return Err("that file is not in the export folder");
    }
    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !is_export_name(name) || !file.is_file() {
        return Err("that is not an export file");
    }
    Ok(file)
}

/// One program to try. The path is always its own argument (or one argument with a fixed prefix), never a
/// shell string, and the program name is fixed here: the webview supplies a path and nothing else.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub program: &'static str,
    pub args: Vec<String>,
    /// Windows Explorer exits 1 even when it worked, so only a failure to start counts there.
    pub ignore_exit_status: bool,
}

/// Canonical Windows paths carry a `\\?\` prefix that Explorer does not accept in `/select,`.
pub fn display_path(path: &str) -> String {
    match path.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        Some(rest) => match rest.strip_prefix(r"UNC\") {
            Some(unc) => format!(r"\\{unc}"),
            None => path.to_string(),
        },
        None => path.to_string(),
    }
}

fn percent_encode_path(path: &str) -> String {
    let mut out = String::new();
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// The commands that show `file` in the file manager, in the order they are tried.
pub fn plans(os: omnis_platform::Os, file: &Path) -> Vec<Plan> {
    use omnis_platform::Os;
    let text = file.display().to_string();
    match os {
        // `open -R` selects the file in Finder.
        Os::Darwin => vec![Plan {
            program: "/usr/bin/open",
            args: vec!["-R".into(), text],
            ignore_exit_status: false,
        }],
        Os::Win32 => vec![Plan {
            program: "explorer.exe",
            args: vec![format!("/select,{}", display_path(&text))],
            ignore_exit_status: true,
        }],
        // org.freedesktop.FileManager1.ShowItems selects the file; xdg-open on the folder is the fallback.
        Os::Linux => {
            let folder = file
                .parent()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "/".into());
            vec![
                Plan {
                    program: "dbus-send",
                    args: vec![
                        "--session".into(),
                        "--print-reply".into(),
                        "--dest=org.freedesktop.FileManager1".into(),
                        "--type=method_call".into(),
                        "/org/freedesktop/FileManager1".into(),
                        "org.freedesktop.FileManager1.ShowItems".into(),
                        format!("array:string:file://{}", percent_encode_path(&text)),
                        "string:".into(),
                    ],
                    ignore_exit_status: false,
                },
                Plan {
                    program: "xdg-open",
                    args: vec![folder],
                    ignore_exit_status: false,
                },
            ]
        }
    }
}

pub fn reveal(root: &Path, requested: &str) -> Result<(), &'static str> {
    let file = validate(root, requested)?;
    for plan in plans(omnis_platform::Os::current(), &file) {
        let status = std::process::Command::new(plan.program)
            .args(&plan.args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        match status {
            Ok(s) if s.success() || plan.ignore_exit_status => return Ok(()),
            _ => continue,
        }
    }
    Err("the file manager could not be opened")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("omnis-reveal-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("exports")).unwrap();
        dir
    }

    #[test]
    fn accepts_an_export_file_under_the_exports_folder() {
        let dir = temp("ok");
        let file = dir.join("exports/ledger-20261022T101500123Z.jsonl");
        fs::write(&file, "{}\n").unwrap();
        let other = dir.join("exports/diagnostics-20261022T101500123Z.jsonl");
        fs::write(&other, "").unwrap();
        assert!(validate(&dir.join("exports"), file.to_str().unwrap()).is_ok());
        assert!(validate(&dir.join("exports"), other.to_str().unwrap()).is_ok());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_paths_outside_the_folder_or_with_other_names() {
        let dir = temp("refuse");
        let outside = dir.join("ledger-20261022T101500123Z.jsonl");
        fs::write(&outside, "").unwrap();
        let odd = dir.join("exports/notes.txt");
        fs::write(&odd, "").unwrap();
        let root = dir.join("exports");
        assert!(validate(&root, outside.to_str().unwrap()).is_err());
        assert!(validate(&root, odd.to_str().unwrap()).is_err());
        assert!(validate(&root, "/etc/passwd").is_err());
        assert!(validate(&root, "").is_err());
        assert!(validate(&root, root.to_str().unwrap()).is_err());
        // `..` is resolved before the check.
        let sneaky = format!(
            "{}/exports/../ledger-20261022T101500123Z.jsonl",
            dir.display()
        );
        assert!(validate(&root, &sneaky).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_points_out_of_the_folder() {
        let dir = temp("link");
        let target = dir.join("secret.txt");
        fs::write(&target, "x").unwrap();
        let link = dir.join("exports/ledger-20261022T101500123Z.jsonl");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(validate(&dir.join("exports"), link.to_str().unwrap()).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_relative_path_is_refused_even_when_it_would_resolve() {
        let dir = temp("relative");
        let file = dir.join("exports/ledger-20261022T101500123Z.jsonl");
        fs::write(&file, "{}\n").unwrap();
        assert!(validate(&dir.join("exports"), "exports/ledger-20261022T101500123Z.jsonl").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn each_os_gets_its_own_fixed_command() {
        use omnis_platform::Os;
        let mac = plans(Os::Darwin, Path::new("/d/exports/ledger-1.jsonl"));
        assert_eq!(mac.len(), 1);
        assert_eq!(mac[0].program, "/usr/bin/open");
        assert_eq!(mac[0].args, ["-R", "/d/exports/ledger-1.jsonl"]);

        let win = plans(Os::Win32, Path::new(r"\\?\C:\Users\Ana\exports\ledger-1.jsonl"));
        assert_eq!(win[0].program, "explorer.exe");
        assert_eq!(win[0].args, [r"/select,C:\Users\Ana\exports\ledger-1.jsonl"]);
        assert!(win[0].ignore_exit_status);

        let linux = plans(Os::Linux, Path::new("/home/a b/exports/ledger-1.jsonl"));
        assert_eq!(linux[0].program, "dbus-send");
        assert!(linux[0]
            .args
            .contains(&"array:string:file:///home/a%20b/exports/ledger-1.jsonl".to_string()));
        assert!(linux[0]
            .args
            .contains(&"org.freedesktop.FileManager1.ShowItems".to_string()));
        assert_eq!(linux[1].program, "xdg-open");
        assert_eq!(linux[1].args, ["/home/a b/exports"]);
    }

    #[test]
    fn verbatim_windows_prefixes_are_stripped() {
        assert_eq!(display_path(r"\\?\C:\x\y"), r"C:\x\y");
        assert_eq!(display_path(r"\\?\UNC\srv\share\y"), r"\\srv\share\y");
        assert_eq!(display_path(r"C:\x"), r"C:\x");
    }

    #[test]
    fn name_pattern_is_strict() {
        assert!(is_export_name("ledger-20261022T101500123Z.jsonl"));
        assert!(!is_export_name("ledger-.jsonl"));
        assert!(!is_export_name("ledger-a b.jsonl"));
        assert!(!is_export_name("other-1.jsonl"));
        assert!(!is_export_name("ledger-1.json"));
    }
}
