//! utilities.*: clipboard (`wl-copy`/`wl-paste` on Wayland, `xclip` on X11), notifications
//! (`org.freedesktop.Notifications` over D-Bus), Do Not Disturb (GNOME `gsettings`). The calendar
//! methods are `E_UNSUPPORTED`: Linux has no system calendar store a helper can reach without
//! picking an application (Evolution, KOrganizer, ...); that is a documented limit, not a stub.
//! Clipboard text travels on stdin and stdout of the tools, never in argv.
//! Fixture: `OMNIS_UTILITIES_FIXTURE` (`pasteboard`, `focus`; calendar items are not served).

use std::sync::Mutex;

use omnis_helper_proto::{Call, CommandSpec, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, Fail, FixtureCache, Step, PLAN_REASON};
use crate::host::Host;

pub const METHODS: &[&str] = &[
    "utilities.calendar.query",
    "utilities.calendar.create",
    "utilities.calendar.update",
    "utilities.calendar.remove",
    "utilities.clipboard.read",
    "utilities.clipboard.write",
    "utilities.notify.post",
    "utilities.notify.list",
    "utilities.notify.focus",
];

pub const CALENDAR: &str =
    "Linux has no system calendar store the helper can reach; the calendar methods are not available here";
const OWNS_UNDO: &str = "the tool journal owns undo";
/// Marker types password managers put on a copied secret (KDE and Klipper convention).
const CONCEALED_TYPES: &[&str] = &["x-kde-passwordManagerHint"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Clip {
    pub types: Vec<String>,
    pub concealed: bool,
    pub source: String,
    pub text: String,
}

pub trait UtilBackend {
    fn read_clip(&mut self) -> Step<Clip>;
    fn write_clip(&mut self, text: &str) -> Step<()>;
    fn notify(&mut self, title: &str, body: &str) -> Step<()>;
    fn focus_installed(&mut self) -> bool;
    fn focus_write(&mut self, enabled: bool) -> Step<()>;
    fn focus_read(&mut self) -> Option<bool>;
}

#[derive(Default)]
pub struct Utilities {
    cache: FixtureCache<FixtureUtil>,
    /// Notifications posted by this helper process (the Notifications spec has no list call).
    posted: Mutex<Vec<(String, String)>>,
}

impl Utilities {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match self.cache.open(host, "utilities", FixtureUtil::parse) {
            Err(why) => ToolResult::unsupported(call.dry_run, why),
            Ok(Some(mut state)) => self.run(&mut *state, call),
            Ok(None) => self.run(&mut LiveUtil { host }, call),
        }
    }

    fn run(&self, be: &mut dyn UtilBackend, call: &Call) -> ToolResult {
        let dry = call.dry_run;
        match call.method {
            "utilities.calendar.query"
            | "utilities.calendar.create"
            | "utilities.calendar.update"
            | "utilities.calendar.remove" => ToolResult::unsupported(dry, CALENDAR),
            "utilities.clipboard.read" => match be.read_clip() {
                Ok(clip) => ToolResult::read(dry, clip_json(&clip), "a clipboard read changes nothing"),
                Err(fail) => fail.into_result(dry),
            },
            "utilities.clipboard.write" => {
                let Some(text) = call.params.str("text") else { return schema(dry) };
                let before = match be.read_clip() {
                    Ok(clip) => {
                        json!({"concealed": clip.concealed, "byte_length": if clip.concealed { 0 } else { clip.text.len() }})
                    }
                    Err(fail) => return fail.into_result(dry),
                };
                if dry {
                    return ToolResult::ok(true, before, json!({"byte_length": text.len()}), PLAN_REASON);
                }
                if let Err(fail) = be.write_clip(text) {
                    return fail.into_result_before(false, before);
                }
                match be.read_clip() {
                    Ok(reread) if !reread.concealed && reread.text == text => {
                        ToolResult::ok(false, before, clip_json(&reread), OWNS_UNDO)
                    }
                    _ => ToolResult::fail(false, ErrorCode::Partial, "the clipboard did not confirm the change")
                        .with_before(before),
                }
            }
            "utilities.notify.post" => {
                let (Some(title), Some(body)) = (call.params.str("title"), call.params.str("body")) else {
                    return schema(dry);
                };
                if title.is_empty() || title.len() > 200 || body.len() > 1000 {
                    return schema(dry);
                }
                if dry {
                    return ToolResult::read(dry, json!({"delivered": false, "planned": "post"}), PLAN_REASON);
                }
                if let Err(fail) = be.notify(title, body) {
                    return fail.into_result(false);
                }
                let mut posted = self.posted.lock().unwrap_or_else(|p| p.into_inner());
                let id = format!("n-{}", posted.len() + 1);
                posted.push((id, title.to_string()));
                if posted.len() > 50 {
                    posted.remove(0);
                }
                ToolResult::read(false, json!({"delivered": true}), "a posted notification cannot be recalled")
            }
            "utilities.notify.list" => {
                let posted = self.posted.lock().unwrap_or_else(|p| p.into_inner());
                let items: Vec<Value> = posted.iter().map(|(id, title)| json!({"id": id, "title": title})).collect();
                ToolResult::read(dry, json!({"items": items}), "a notification list changes nothing")
            }
            "utilities.notify.focus" => {
                let (Some(enabled), Some(name)) = (call.params.bool("enabled"), call.params.str("shortcut")) else {
                    return schema(dry);
                };
                if name.is_empty()
                    || name.len() > 64
                    || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_'))
                {
                    return schema(dry);
                }
                if !be.focus_installed() {
                    return ToolResult::unsupported(
                        dry,
                        "Do Not Disturb has no toggle here (GNOME settings are not available)",
                    );
                }
                if dry {
                    return ToolResult::read(true, json!({"enabled": enabled}), PLAN_REASON);
                }
                if let Err(fail) = be.focus_write(enabled) {
                    return fail.into_result(false);
                }
                match be.focus_read() {
                    None => ToolResult::fail(false, ErrorCode::Partial, "Focus state could not be read back"),
                    Some(state) => ToolResult::read(false, json!({"enabled": state}), OWNS_UNDO),
                }
            }
            _ => ToolResult::unsupported(dry, "the helper does not implement that method"),
        }
    }
}

fn clip_json(clip: &Clip) -> Value {
    json!({
        "types": clip.types.join(","),
        "concealed": clip.concealed,
        "source_bundle_id": clip.source,
        "text": if clip.concealed { "" } else { clip.text.as_str() },
        "byte_length": if clip.concealed { 0 } else { clip.text.len() },
    })
}

// ---------------------------------------------------------------- fixture

pub struct FixtureUtil {
    clip: Clip,
    installed: bool,
    enabled: bool,
    readable: bool,
}

impl FixtureUtil {
    fn parse(json: &Value) -> Option<FixtureUtil> {
        json.as_object()?;
        let board = json.get("pasteboard").cloned().unwrap_or(Value::Null);
        let types: Vec<String> = board["types"]
            .as_array()
            .map(|t| t.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let focus = json.get("focus").cloned().unwrap_or(Value::Null);
        Some(FixtureUtil {
            clip: Clip {
                concealed: types.iter().any(|t| CONCEALED_TYPES.contains(&t.as_str())),
                types,
                source: board["source"].as_str().unwrap_or("").to_string(),
                text: board["text"].as_str().unwrap_or("").to_string(),
            },
            installed: focus["installed"].as_bool().unwrap_or(false),
            enabled: focus["enabled"].as_bool().unwrap_or(false),
            readable: focus["readable"].as_bool().unwrap_or(true),
        })
    }
}

impl UtilBackend for FixtureUtil {
    fn read_clip(&mut self) -> Step<Clip> {
        Ok(self.clip.clone())
    }

    fn write_clip(&mut self, text: &str) -> Step<()> {
        self.clip =
            Clip { types: vec!["text/plain".into()], concealed: false, source: String::new(), text: text.to_string() };
        Ok(())
    }

    fn notify(&mut self, _title: &str, _body: &str) -> Step<()> {
        Ok(())
    }

    fn focus_installed(&mut self) -> bool {
        self.installed
    }

    fn focus_write(&mut self, enabled: bool) -> Step<()> {
        self.enabled = enabled;
        Ok(())
    }

    fn focus_read(&mut self) -> Option<bool> {
        self.readable.then_some(self.enabled)
    }
}

// ---------------------------------------------------------------- live

pub struct LiveUtil<'a> {
    host: &'a Host,
}

const BANNERS: [&str; 3] = ["gsettings", "org.gnome.desktop.notifications", "show-banners"];

impl LiveUtil<'_> {
    fn wayland_tools(&self) -> bool {
        self.host.var("WAYLAND_DISPLAY").is_some()
    }

    fn no_clipboard() -> Fail {
        Fail::unsupported("no clipboard tool is available (install wl-clipboard on Wayland or xclip on X11)")
    }

    /// Tries the session's own tool first, then the other. `None`: neither is installed.
    fn read_with(&self, wayland_first: bool) -> Option<(String, Vec<String>)> {
        let order: [bool; 2] = if wayland_first { [true, false] } else { [false, true] };
        for wayland in order {
            let (program, text_args, type_args): (&str, &[&str], &[&str]) = if wayland {
                ("wl-paste", &["--no-newline"], &["--list-types"])
            } else {
                ("xclip", &["-selection", "clipboard", "-o"], &["-selection", "clipboard", "-t", "TARGETS", "-o"])
            };
            match self.host.run(program, text_args) {
                Err(_) => continue,
                Ok(text) => {
                    let types = self
                        .host
                        .stdout(program, type_args)
                        .map(|t| t.lines().map(str::to_string).collect())
                        .unwrap_or_default();
                    // A failing read of an empty or non-text clipboard is an empty clipboard, not an error.
                    return Some((if text.success() { text.stdout } else { String::new() }, types));
                }
            }
        }
        None
    }
}

impl UtilBackend for LiveUtil<'_> {
    fn read_clip(&mut self) -> Step<Clip> {
        let (text, types) = self.read_with(self.wayland_tools()).ok_or_else(Self::no_clipboard)?;
        Ok(Clip {
            concealed: types.iter().any(|t| CONCEALED_TYPES.contains(&t.as_str())),
            types,
            source: String::new(),
            text,
        })
    }

    fn write_clip(&mut self, text: &str) -> Step<()> {
        let attempts: [(&str, &[&str]); 2] = [("wl-copy", &[]), ("xclip", &["-selection", "clipboard", "-i"])];
        let order: Vec<&(&str, &[&str])> =
            if self.wayland_tools() { attempts.iter().collect() } else { attempts.iter().rev().collect() };
        for (program, args) in order {
            let spec = CommandSpec::new(program, args).with_stdin(text.as_bytes().to_vec());
            match self.host.runner.run(&spec) {
                Ok(out) if out.success() => {
                    self.host.settle();
                    return Ok(());
                }
                Ok(_) => return Err(Fail::denied("the clipboard refused the change")),
                Err(_) => continue,
            }
        }
        Err(Self::no_clipboard())
    }

    fn notify(&mut self, title: &str, body: &str) -> Step<()> {
        self.host
            .session_bus
            .notify(title, body)
            .map(|_| ())
            .map_err(|_| Fail::unsupported("the notification could not be posted"))
    }

    fn focus_installed(&mut self) -> bool {
        self.host.stdout(BANNERS[0], &["get", BANNERS[1], BANNERS[2]]).is_some()
    }

    fn focus_write(&mut self, enabled: bool) -> Step<()> {
        // Do Not Disturb is "banners off".
        let value = if enabled { "false" } else { "true" };
        self.host
            .stdout(BANNERS[0], &["set", BANNERS[1], BANNERS[2], value])
            .map(|_| ())
            .ok_or_else(|| Fail::denied("the Do Not Disturb change was refused"))
    }

    fn focus_read(&mut self) -> Option<bool> {
        self.host.settle();
        self.host.stdout(BANNERS[0], &["get", BANNERS[1], BANNERS[2]]).map(|t| t.trim() == "false")
    }
}

#[cfg(test)]
#[path = "utilities_tests.rs"]
mod tests;
