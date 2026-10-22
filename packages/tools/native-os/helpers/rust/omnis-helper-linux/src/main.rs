use std::sync::Arc;

use omnis_helper_linux::host::Host;

fn main() {
    #[cfg(unix)]
    {
        let args: Vec<String> = std::env::args().collect();
        if let Some((program, arguments)) = omnis_helper_linux::pty::pty_invocation(&args) {
            std::process::exit(omnis_helper_linux::pty::run_pty(&program, &arguments));
        }
    }
    let bridge = omnis_helper_linux::build_bridge(Arc::new(Host::system()));
    let stdin = std::io::stdin().lock();
    let stdout = std::io::stdout().lock();
    if omnis_helper_proto::serve(&bridge, stdin, stdout).is_err() {
        std::process::exit(1);
    }
}
