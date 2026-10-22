//! apps.open_url: opens a meeting link in its default handler through `ShellExecuteExW`. Only
//! `zoommtg://`, `msteams://` and `https://` URLs are accepted; the URL is never passed to a shell,
//! never echoed in a reply (a meeting URL can carry a passcode) and never logged.

use std::sync::Mutex;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::json;

use crate::common::schema;
use crate::host::Host;

pub const METHODS: &[&str] = &["apps.open_url"];

const MAX_URL: usize = 2048;
const SCHEMES: [&str; 3] = ["zoommtg", "msteams", "https"];

/// `ShellExecuteExW` on a URL (verb `open`). The caller has validated it.
pub trait UrlOpener: Send + Sync {
    fn open(&self, url: &str) -> Result<(), String>;
}

/// The lower-case scheme when the URL is acceptable: a listed scheme, `://`, a non-empty authority
/// without credentials, and only printable ASCII (a URL is percent-encoded; anything else is refused).
pub fn accepted_scheme(url: &str) -> Option<&'static str> {
    if url.is_empty() || url.len() > MAX_URL || !url.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    let scheme = SCHEMES.iter().copied().find(|s| s.eq_ignore_ascii_case(scheme))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') || authority.starts_with(':') {
        return None;
    }
    Some(scheme)
}

pub fn handle(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Some(url) = call.params.str("url") else { return schema(dry) };
    let Some(scheme) = accepted_scheme(url) else {
        return ToolResult::fail(dry, ErrorCode::Denied, "only zoommtg, msteams and https meeting URLs can be opened")
            .with_reason("nothing was opened");
    };
    if !dry && host.urls.open(url).is_err() {
        return ToolResult::fail(dry, ErrorCode::Denied, "the shell refused to open the URL")
            .with_reason("nothing was opened");
    }
    ToolResult::ok(
        dry,
        json!({"opened": false}),
        json!({"opened": !dry, "scheme": scheme}),
        "opening a link starts another program, which cannot be undone from here",
    )
}

/// Hosts other than Windows have no shell to hand a URL to.
pub struct NoUrls;

impl UrlOpener for NoUrls {
    fn open(&self, _url: &str) -> Result<(), String> {
        Err("not Windows".to_string())
    }
}

#[derive(Default)]
pub struct FakeUrls {
    pub opened: Mutex<Vec<String>>,
    pub refuse: Mutex<bool>,
}

impl UrlOpener for FakeUrls {
    fn open(&self, url: &str) -> Result<(), String> {
        if *self.refuse.lock().unwrap() {
            return Err("refused".to_string());
        }
        self.opened.lock().unwrap().push(url.to_string());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};

    fn go(t: &TestHost, url: &str, dry: bool) -> ToolResult {
        call(&|c: &Call| handle(&t.host, c), "apps.open_url", &[("url", url)], dry)
    }

    #[test]
    fn opens_zoom_teams_and_https_links_without_echoing_them() {
        let t = TestHost::new();
        for (url, scheme) in [
            ("zoommtg://zoom.us/join?confno=123456789&pwd=secretpass", "zoommtg"),
            ("msteams://teams.microsoft.com/l/meetup-join/19%3ameeting", "msteams"),
            ("https://meet.google.com/abc-defg-hij", "https"),
            ("HTTPS://example.com", "https"),
        ] {
            let r = go(&t, url, false);
            assert!(r.ok, "{url}: {r:?}");
            assert_eq!(r.after, json!({"opened": true, "scheme": scheme}));
            assert!(!r.to_value().to_string().contains("secretpass"));
        }
        assert_eq!(t.urls.opened.lock().unwrap().len(), 4);
    }

    #[test]
    fn other_schemes_and_odd_shapes_are_refused_before_the_shell() {
        let t = TestHost::new();
        for url in [
            "file:///C:/Windows/System32/calc.exe",
            "http://example.com",
            "ms-settings:",
            "javascript:alert(1)",
            "ssh://host",
            "calc.exe",
            "C:\\Windows\\System32\\cmd.exe",
            "https://",
            "https:///path",
            "https://user:pw@example.com/",
            "https://exa mple.com",
            "https://example.com/\u{0}",
            "https://example.com\\evil",
            "zoommtg:///join",
            "",
        ] {
            assert_eq!(code(&go(&t, url, false)), "E_DENIED", "{url:?}");
        }
        assert!(go(&t, &format!("https://example.com/{}", "a".repeat(2100)), false).error.is_some());
        assert!(t.urls.opened.lock().unwrap().is_empty());
    }

    #[test]
    fn a_dry_run_opens_nothing_and_a_refusing_shell_is_denied() {
        let t = TestHost::new();
        let dry = go(&t, "https://example.com/m", true);
        assert!(dry.ok && dry.dry_run);
        assert_eq!(dry.after, json!({"opened": false, "scheme": "https"}));
        assert!(t.urls.opened.lock().unwrap().is_empty());
        *t.urls.refuse.lock().unwrap() = true;
        let r = go(&t, "https://example.com/m", false);
        assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "the shell refused to open the URL"));
        let missing = call(&|c: &Call| handle(&t.host, c), "apps.open_url", &[], false);
        assert_eq!(explanation(&missing), "arguments do not match the schema");
    }
}
