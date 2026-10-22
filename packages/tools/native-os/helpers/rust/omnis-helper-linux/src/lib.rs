//! `omnis-native-helper` for Linux: the Swift helper's wire format (`omnis-helper-proto`) over
//! D-Bus and CLI tools. Each group module owns its methods, backend selection and fixture.

use std::sync::Arc;

use omnis_helper_proto::{Bridge, Call, Dispatcher};

pub mod apps;
pub mod audio;
pub mod common;
pub mod connectivity;
pub mod dbus;
pub mod display;
pub mod host;
pub mod keychain;
pub mod permissions;
pub mod power;
pub mod process;
pub mod procfs;
#[cfg(unix)]
pub mod pty;
pub mod testing;
pub mod utilities;

use host::Host;

fn add<F>(dispatcher: &mut Dispatcher, methods: &[&str], handler: F)
where
    F: Fn(&Call) -> omnis_helper_proto::ToolResult + Send + Sync + 'static,
{
    let handler = Arc::new(handler);
    for method in methods {
        let handler = handler.clone();
        dispatcher.register(method, Box::new(move |call| handler(call)));
    }
}

/// Every method this helper implements, registered once. `helper.capabilities` reports exactly this set.
pub fn build_dispatcher(host: Arc<Host>) -> Dispatcher {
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
    let h = host;
    add(&mut d, process::METHODS, move |c| process::handle(&h, c));
    d
}

pub fn build_bridge(host: Arc<Host>) -> Bridge {
    Bridge::new(build_dispatcher(host))
}
