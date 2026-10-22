//! "Export" reveals the file the daemon wrote, in Finder. This is a fixed command: the webview cannot pass a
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

pub fn reveal(root: &Path, requested: &str) -> Result<(), &'static str> {
    let file = validate(root, requested)?;
    // `open -R` selects the file in Finder. The path is one argument, never a shell string.
    std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(&file)
        .status()
        .map_err(|_| "Finder could not be opened")
        .and_then(|s| {
            if s.success() {
                Ok(())
            } else {
                Err("Finder could not be opened")
            }
        })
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
    fn name_pattern_is_strict() {
        assert!(is_export_name("ledger-20261022T101500123Z.jsonl"));
        assert!(!is_export_name("ledger-.jsonl"));
        assert!(!is_export_name("ledger-a b.jsonl"));
        assert!(!is_export_name("other-1.jsonl"));
        assert!(!is_export_name("ledger-1.json"));
    }
}
