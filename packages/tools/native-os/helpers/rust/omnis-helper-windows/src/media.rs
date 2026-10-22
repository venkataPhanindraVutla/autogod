//! `smtc.state` and `smtc.control` (T-401): the System Media Transport Controls
//! (SMTC) sessions of Windows, for `media.player.state` and `media.player.control`. Every app that
//! shows up in the system media overlay (Spotify, Apple Music, a browser tab, Media Player) is a
//! session. A request names an app by a substring of its AppUserModelID (`spotify`), or leaves it
//! out for the session Windows considers current. SMTC has no volume and no speed, so neither is
//! offered. A control call returns once the app accepted the command; the caller reads the state
//! back, because an app may take a moment to apply it. Live backend: `sys/media.rs`, Windows only.
//! Track titles are third-party text: the caller tags them untrusted.

use omnis_helper_proto::{Call, ToolResult};
use serde_json::json;

use crate::common::{schema, PLAN_REASON, READ_REASON};

pub const METHODS: &[&str] = &["smtc.state", "smtc.control"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Play {
    Playing,
    Paused,
    Stopped,
    /// Opened, changing, closed: not a state the tools report.
    Other,
}

impl Play {
    fn wire(self) -> Option<&'static str> {
        match self {
            Play::Playing => Some("playing"),
            Play::Paused => Some("paused"),
            Play::Stopped => Some("stopped"),
            Play::Other => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Session {
    /// The AppUserModelID of the app that owns the session, e.g. `Spotify.exe`.
    pub app: String,
    pub current: bool,
    pub play: Play,
    pub position_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
    pub title: String,
    pub artist: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    Play,
    Pause,
    Next,
    Previous,
    Seek(f64),
}

#[derive(Debug, PartialEq)]
pub enum MediaError {
    Unavailable(String),
    Failed(String),
}

pub trait MediaBackend: Send + Sync {
    fn sessions(&self) -> Result<Vec<Session>, MediaError>;
    /// `Ok(false)`: the app refused the command.
    fn control(&self, app: &str, action: Action) -> Result<bool, MediaError>;
}

/// SMTC stores the position as of its last update. While a track plays, the elapsed time since then
/// is added, so a read after a seek or a pause shows where the track is now. A timestamp from the
/// future, or hours old, is not trusted: the stored value is reported.
pub fn estimate_position(position: f64, last_updated_ticks: i64, now_ticks: i64, playing: bool, rate: f64) -> f64 {
    if !playing || !(0.0..=4.0).contains(&rate) {
        return position;
    }
    let elapsed = (now_ticks - last_updated_ticks) as f64 / 10_000_000.0;
    if (0.0..=6.0 * 3600.0).contains(&elapsed) {
        position + elapsed * rate
    } else {
        position
    }
}

fn valid_filter(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '!' | '-' | '+'))
}

/// The session a request means: the named app, else the current one, else one that is playing, else the first.
pub fn pick<'a>(sessions: &'a [Session], app: Option<&str>) -> Option<&'a Session> {
    match app {
        Some(filter) => {
            let wanted = filter.to_ascii_lowercase();
            let mut matching = sessions.iter().filter(|s| s.app.to_ascii_lowercase().contains(&wanted));
            let first = matching.next();
            let preferred =
                sessions.iter().find(|s| s.app.to_ascii_lowercase().contains(&wanted) && s.play == Play::Playing);
            preferred.or(first)
        }
        None => sessions
            .iter()
            .find(|s| s.current)
            .or_else(|| sessions.iter().find(|s| s.play == Play::Playing))
            .or_else(|| sessions.first()),
    }
}

fn rounded(value: Option<f64>) -> serde_json::Value {
    match value {
        Some(v) if v.is_finite() && v >= 0.0 => json!(v.round() as i64),
        _ => serde_json::Value::Null,
    }
}

fn state_json(session: &Session) -> Option<serde_json::Value> {
    let state = session.play.wire()?;
    Some(json!({
        "app": session.app,
        "state": state,
        "position_seconds": rounded(session.position_seconds),
        "duration_seconds": rounded(session.duration_seconds),
        "title": session.title.chars().take(200).collect::<String>(),
        "artist": session.artist.chars().take(200).collect::<String>(),
    }))
}

const NO_SESSION: &str = "no media session is running: start the player and play something first";

fn app_param(call: &Call) -> Result<Option<String>, ()> {
    if !call.params.has("app") {
        return Ok(None);
    }
    call.params.str("app").filter(|a| valid_filter(a)).map(|a| Some(a.to_string())).ok_or(())
}

pub fn handle(backend: &dyn MediaBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Ok(app) = app_param(call) else { return schema(dry) };
    let action = match call.method {
        "smtc.state" => None,
        "smtc.control" => {
            let parsed = match call.params.str("action") {
                Some("play") => Action::Play,
                Some("pause") => Action::Pause,
                Some("next") => Action::Next,
                Some("previous") => Action::Previous,
                Some("seek") => {
                    let Some(seconds) = call.params.float("position_seconds").filter(|s| (0.0..=86_400.0).contains(s))
                    else {
                        return schema(dry);
                    };
                    Action::Seek(seconds)
                }
                _ => return schema(dry),
            };
            Some(parsed)
        }
        _ => return ToolResult::unsupported(dry, "the helper does not implement that method"),
    };
    let sessions = match backend.sessions() {
        Ok(sessions) => sessions,
        Err(MediaError::Unavailable(why) | MediaError::Failed(why)) => return ToolResult::unsupported(dry, why),
    };
    let Some(session) = pick(&sessions, app.as_deref()) else { return ToolResult::unsupported(dry, NO_SESSION) };
    let Some(state) = state_json(session) else {
        return ToolResult::unsupported(dry, "the media session is changing or closed: try again in a moment");
    };
    let Some(action) = action else { return ToolResult::read(dry, state, READ_REASON) };
    if dry {
        return ToolResult::ok(true, state, json!({"planned": call.params.str("action")}), PLAN_REASON);
    }
    match backend.control(&session.app, action) {
        Ok(true) => {
            ToolResult::ok(false, state, json!({"accepted": true}), "transport is undone by a new control call")
        }
        Ok(false) => ToolResult::unsupported(false, "the app did not accept the command"),
        Err(MediaError::Unavailable(why) | MediaError::Failed(why)) => ToolResult::unsupported(false, why),
    }
}
