//! The T-401 groups (`search.query`, `env.user.*`, `screen.capture`, `smtc.*`). Each owns
//! its backend trait; they are held here, apart from `Host`, so adding a group never changes the
//! struct every other group and test builds. On Windows the backends are the live ones in
//! `sys/`; anywhere else they say the helper is not on Windows.

use std::sync::Arc;

use crate::envuser::{Entry, EnvError, Kind, UserEnvBackend};
use crate::media::{Action, MediaBackend, MediaError, Session};
use crate::screen::{Area, Frame, ScreenBackend, ScreenError};
use crate::search::{SearchAnswer, SearchBackend, SearchError, SearchRequest};
use crate::unavailable::REASON;

#[derive(Clone)]
pub struct Extras {
    pub search: Arc<dyn SearchBackend>,
    pub env_user: Arc<dyn UserEnvBackend>,
    pub screen: Arc<dyn ScreenBackend>,
    pub media: Arc<dyn MediaBackend>,
}

/// The backends of this machine: live on Windows, "not Windows" elsewhere.
pub fn system_extras() -> Extras {
    #[cfg(windows)]
    {
        crate::sys::extras()
    }
    #[cfg(not(windows))]
    {
        offline()
    }
}

pub fn offline() -> Extras {
    let off = Arc::new(Offline);
    Extras { search: off.clone(), env_user: off.clone(), screen: off.clone(), media: off }
}

pub struct Offline;

impl SearchBackend for Offline {
    fn query(&self, _request: &SearchRequest) -> Result<SearchAnswer, SearchError> {
        Err(SearchError::Unavailable(REASON.to_string()))
    }
}

impl UserEnvBackend for Offline {
    fn names(&self) -> Result<Vec<String>, EnvError> {
        Err(EnvError::Unavailable(REASON.to_string()))
    }
    fn read(&self, _name: &str) -> Result<Option<Entry>, EnvError> {
        Err(EnvError::Unavailable(REASON.to_string()))
    }
    fn write(&self, _name: &str, _value: &str, _kind: Kind) -> Result<(), EnvError> {
        Err(EnvError::Unavailable(REASON.to_string()))
    }
    fn delete(&self, _name: &str) -> Result<bool, EnvError> {
        Err(EnvError::Unavailable(REASON.to_string()))
    }
    fn broadcast(&self) {}
}

impl ScreenBackend for Offline {
    fn grab(&self, _area: Area) -> Result<Frame, ScreenError> {
        Err(ScreenError::Unavailable(REASON.to_string()))
    }
    fn encode_png(&self, _frame: &Frame) -> Result<Vec<u8>, ScreenError> {
        Err(ScreenError::Unavailable(REASON.to_string()))
    }
    fn set_clipboard_dib(&self, _dib: &[u8]) -> Result<(), ScreenError> {
        Err(ScreenError::Unavailable(REASON.to_string()))
    }
    fn clipboard_has_image(&self) -> bool {
        false
    }
}

impl MediaBackend for Offline {
    fn sessions(&self) -> Result<Vec<Session>, MediaError> {
        Err(MediaError::Unavailable(REASON.to_string()))
    }
    fn control(&self, _app: &str, _action: Action) -> Result<bool, MediaError> {
        Err(MediaError::Unavailable(REASON.to_string()))
    }
}
