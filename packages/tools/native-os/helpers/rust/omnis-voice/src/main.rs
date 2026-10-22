use omnis_voice::{fake_sidecar, modes};

const USAGE: &str =
    "usage: omnis-voice-helper --voice | --record <path> <seconds> | --transcribe <wav> [glossary.txt]\n";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let code = match args.get(1).map(String::as_str) {
        Some("--voice") => modes::run_voice(),
        Some("--record") if args.len() == 4 => match args[3].parse::<f64>() {
            Ok(seconds) if seconds > 0.0 && seconds <= 120.0 => modes::record(&args[2], seconds),
            _ => usage(),
        },
        Some("--transcribe") if args.len() >= 3 => modes::transcribe(&args[2], args.get(3).map(String::as_str)),
        Some("--fake-sidecar") => fake_sidecar::run(),
        _ => usage(),
    };
    std::process::exit(code);
}

fn usage() -> i32 {
    eprint!("{USAGE}");
    64
}
