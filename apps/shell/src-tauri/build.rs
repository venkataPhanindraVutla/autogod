fn main() {
    // generate_context! requires frontendDist to exist. `pnpm --filter @omnis/shell-ui build` fills it;
    // an empty directory lets `cargo build` and `cargo test` run without the web build.
    let _ = std::fs::create_dir_all("../ui/dist");
    tauri_build::build();
}
