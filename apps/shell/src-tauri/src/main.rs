// Release builds on Windows would hide the console; macOS ignores this.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    omnis_shell::run();
}
