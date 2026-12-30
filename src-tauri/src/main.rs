#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Headless `run` is handled before any Tauri/WebKit initialization so CLI
    // invocations never create a desktop window.
    if let Some(code) = kova_agent_lib::cli::run_if_requested() {
        std::process::exit(code);
    }
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
    kova_agent_lib::run()
}
