//! System Media Transport Controls: `GlobalSystemMediaTransportControlsSessionManager`. One session
//! per app that publishes media controls. Commands are the `Try*Async` calls, which answer whether
//! the app accepted them.

use std::time::{SystemTime, UNIX_EPOCH};

use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession, GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};

use super::com;
use crate::media::{estimate_position, Action, MediaBackend, MediaError, Play, Session};

pub struct Smtc;

/// Seconds between 1601-01-01 (the WinRT `DateTime` epoch) and 1970-01-01.
const EPOCH_GAP_TICKS: i64 = 116_444_736_000_000_000;

fn manager() -> Result<GlobalSystemMediaTransportControlsSessionManager, MediaError> {
    com();
    GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .and_then(|op| op.join())
        .map_err(|_| MediaError::Unavailable("the system media controls are not available".to_string()))
}

fn now_ticks() -> i64 {
    let since_unix = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() / 100).unwrap_or(0);
    EPOCH_GAP_TICKS + since_unix as i64
}

fn describe(session: &GlobalSystemMediaTransportControlsSession, current: bool) -> Option<Session> {
    let app = session.SourceAppUserModelId().ok()?.to_string();
    let info = session.GetPlaybackInfo().ok()?;
    let status = info.PlaybackStatus().ok()?;
    let play = if status == Status::Playing {
        Play::Playing
    } else if status == Status::Paused {
        Play::Paused
    } else if status == Status::Stopped {
        Play::Stopped
    } else {
        Play::Other
    };
    let rate = info.PlaybackRate().ok().and_then(|r| r.Value().ok()).unwrap_or(1.0);
    let (mut position, mut duration) = (None, None);
    if let Ok(timeline) = session.GetTimelineProperties() {
        let start = timeline.StartTime().map(|t| t.Duration).unwrap_or(0);
        let end = timeline.EndTime().map(|t| t.Duration).unwrap_or(0);
        if end > start {
            duration = Some((end - start) as f64 / 10_000_000.0);
        }
        if let Ok(at) = timeline.Position() {
            let stored = (at.Duration - start) as f64 / 10_000_000.0;
            let updated = timeline.LastUpdatedTime().map(|t| t.UniversalTime).unwrap_or(0);
            let estimated = estimate_position(stored, updated, now_ticks(), play == Play::Playing, f64::from(rate));
            position = Some(duration.map_or(estimated, |d| estimated.min(d)).max(0.0));
        }
    }
    let (mut title, mut artist) = (String::new(), String::new());
    if let Ok(properties) = session.TryGetMediaPropertiesAsync().and_then(|op| op.join()) {
        title = properties.Title().map(|t| t.to_string()).unwrap_or_default();
        artist = properties.Artist().map(|t| t.to_string()).unwrap_or_default();
    }
    Some(Session { app, current, play, position_seconds: position, duration_seconds: duration, title, artist })
}

impl MediaBackend for Smtc {
    fn sessions(&self) -> Result<Vec<Session>, MediaError> {
        let manager = manager()?;
        let current =
            manager.GetCurrentSession().ok().and_then(|s| s.SourceAppUserModelId().ok()).map(|id| id.to_string());
        let list = manager
            .GetSessions()
            .map_err(|_| MediaError::Failed("the media sessions could not be listed".to_string()))?;
        Ok(list
            .into_iter()
            .filter_map(|session| {
                let is_current = current
                    .as_deref()
                    .is_some_and(|id| session.SourceAppUserModelId().is_ok_and(|own| own.to_string() == id));
                describe(&session, is_current)
            })
            .collect())
    }

    fn control(&self, app: &str, action: Action) -> Result<bool, MediaError> {
        let manager = manager()?;
        let list = manager
            .GetSessions()
            .map_err(|_| MediaError::Failed("the media sessions could not be listed".to_string()))?;
        let session = list
            .into_iter()
            .find(|s| s.SourceAppUserModelId().is_ok_and(|id| id.to_string() == app))
            .ok_or_else(|| MediaError::Failed("the media session ended before the command".to_string()))?;
        let accepted = match action {
            Action::Play => session.TryPlayAsync().and_then(|op| op.join()),
            Action::Pause => session.TryPauseAsync().and_then(|op| op.join()),
            Action::Next => session.TrySkipNextAsync().and_then(|op| op.join()),
            Action::Previous => session.TrySkipPreviousAsync().and_then(|op| op.join()),
            Action::Seek(seconds) => {
                session.TryChangePlaybackPositionAsync((seconds * 10_000_000.0) as i64).and_then(|op| op.join())
            }
        };
        accepted.map_err(|_| MediaError::Failed("the app did not answer the command".to_string()))
    }
}
