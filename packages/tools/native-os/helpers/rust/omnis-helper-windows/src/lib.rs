//! `omnis-native-helper.exe` for Windows: the Swift helper's wire format (`omnis-helper-proto`) over
//! Win32 and WinRT. Each group module owns its methods, its backend trait and its fixture; the live
//! backends are in `sys/` and compile on Windows only, so everything else runs and is tested on any
//! host. Windows itself is compile-checked (`cargo check --target x86_64-pc-windows-msvc`).

use std::sync::Arc;

use omnis_helper_proto::{Bridge, Call, Dispatcher, ToolResult};

pub mod apps;
pub mod audio;
pub mod common;
pub mod connectivity;
pub mod display;
pub mod envuser;
pub mod extras;
pub mod host;
pub mod keychain;
pub mod media;
pub mod netlogic;
pub mod openurl;
pub mod permissions;
pub mod power;
pub mod process;
pub mod pty;
pub mod registry;
pub mod screen;
pub mod search;
#[cfg(windows)]
pub mod sys;
pub mod testing;
pub mod unavailable;
pub mod utilities;
pub mod winapps;

use host::Host;

fn add<F>(dispatcher: &mut Dispatcher, methods: &[&str], handler: F)
where
    F: Fn(&Call) -> ToolResult + Send + Sync + 'static,
{
    let handler = Arc::new(handler);
    for method in methods {
        let handler = handler.clone();
        dispatcher.register(method, Box::new(move |call| handler(call)));
    }
}

/// Every method this helper implements, registered once. `helper.capabilities` reports exactly this set.
pub fn build_dispatcher(host: Arc<Host>) -> Dispatcher {
    build_dispatcher_with(host, extras::system_extras())
}

/// As `build_dispatcher`, with the T-401 backends (search, user environment, screen, media sessions) given.
pub fn build_dispatcher_with(host: Arc<Host>, extras: extras::Extras) -> Dispatcher {
    let mut d = Dispatcher::new();
    let audio = Arc::new(audio::Audio::default());
    let display = Arc::new(display::Display::default());
    let connectivity = Arc::new(connectivity::Connectivity);
    let power = Arc::new(power::Power::default());
    let apps = Arc::new(apps::Apps::default());
    let utilities = Arc::new(utilities::Utilities::default());
    let h = host.clone();
    add(&mut d, audio::METHODS, move |c| audio.handle(&h, c));
    let h = host.clone();
    add(&mut d, display::METHODS, move |c| display.handle(&h, c));
    let h = host.clone();
    add(&mut d, connectivity::METHODS, move |c| connectivity.handle(&h, c));
    let h = host.clone();
    add(&mut d, power::METHODS, move |c| power.handle(&h, c));
    let h = host.clone();
    add(&mut d, apps::METHODS, move |c| apps.handle(&h, c));
    let h = host.clone();
    add(&mut d, utilities::METHODS, move |c| utilities.handle(&h, c));
    let h = host.clone();
    add(&mut d, keychain::METHODS, move |c| keychain::handle(&h, c));
    let h = host.clone();
    add(&mut d, permissions::METHODS, move |c| permissions::handle(&h, c));
    let h = host.clone();
    add(&mut d, registry::METHODS, move |c| registry::handle(&h, c));
    let h = host.clone();
    add(&mut d, openurl::METHODS, move |c| openurl::handle(&h, c));
    let h = host;
    add(&mut d, process::METHODS, move |c| process::handle(&h, c));
    let backend = extras.search;
    add(&mut d, search::METHODS, move |c| search::handle(backend.as_ref(), c));
    let backend = extras.env_user;
    add(&mut d, envuser::METHODS, move |c| envuser::handle(backend.as_ref(), c));
    let backend = extras.screen;
    add(&mut d, screen::METHODS, move |c| screen::handle(backend.as_ref(), c));
    let backend = extras.media;
    add(&mut d, media::METHODS, move |c| media::handle(backend.as_ref(), c));
    d
}

pub fn build_bridge(host: Arc<Host>) -> Bridge {
    Bridge::new(build_dispatcher(host))
}

/// The host the binary runs with: live Windows backends on Windows, and on any other host the
/// "not Windows" backends, which still serve fixtures (that is how the binary tests run on macOS).
pub fn system_host() -> Host {
    #[cfg(windows)]
    {
        sys::system_host()
    }
    #[cfg(not(windows))]
    {
        off_windows_host()
    }
}

#[cfg(not(windows))]
fn off_windows_host() -> Host {
    use std::sync::Mutex;
    use std::time::Duration;

    use unavailable::Unavailable;

    let off = Arc::new(Unavailable);
    Host {
        env: Arc::new(omnis_helper_proto::ProcessEnv),
        audio: Mutex::new(Box::new(Unavailable)),
        display: Mutex::new(Box::new(Unavailable)),
        conn: Mutex::new(Box::new(Unavailable)),
        apps: Mutex::new(Box::new(Unavailable)),
        util: Mutex::new(Box::new(Unavailable)),
        secrets: off.clone(),
        privacy: off.clone(),
        procs: off.clone(),
        power: off,
        registry: Arc::new(registry::NoRegistry),
        urls: Arc::new(openurl::NoUrls),
        settle: Duration::ZERO,
        sample: Duration::ZERO,
        wait: Duration::ZERO,
    }
}
