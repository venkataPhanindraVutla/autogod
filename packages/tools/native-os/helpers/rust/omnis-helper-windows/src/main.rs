use std::sync::Arc;

fn main() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().collect();
        if let Some((program, arguments)) = omnis_helper_windows::pty::pty_invocation(&args) {
            std::process::exit(omnis_helper_windows::pty::run_pty(&program, &arguments));
        }
    }
    let bridge = omnis_helper_windows::build_bridge(Arc::new(omnis_helper_windows::system_host()));
    let stdin = std::io::stdin().lock();
    let stdout = std::io::stdout().lock();
    if omnis_helper_proto::serve(&bridge, stdin, stdout).is_err() {
        std::process::exit(1);
    }
}
