//! Dedicated headless CLI binary (`kova run ...`). It links the same Rust
//! engine as the desktop app but never initializes Tauri or opens a window.

fn main() {
    std::process::exit(kova_agent_lib::cli::run_cli_binary());
}
