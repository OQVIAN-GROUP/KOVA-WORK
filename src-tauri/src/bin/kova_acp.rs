//! Standalone `kova-acp` binary — Agent Client Protocol stdio JSON-RPC 2.0 server.

fn main() {
    std::process::exit(kova_agent_lib::acp::run_acp_stdio());
}
