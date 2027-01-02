use kova_agent_lib::exec_backend::{ContainerBackend, ExecRequest, ExecutionBackend};
use std::time::Duration;

#[test]
fn container_backend_e2e_smoke() {
    let runtime = std::env::var("KOVA_CONTAINER_RUNTIME").unwrap_or_default();
    if runtime.trim().is_empty() {
        eprintln!("skipping container backend E2E (set KOVA_CONTAINER_RUNTIME=docker|podman)");
        return;
    }
    let profile = std::env::var("KOVA_CONTAINER_PROFILE").unwrap_or_else(|_| "alpine".into());
    let backend = ContainerBackend::from_profile(&profile, Some(runtime.clone())).unwrap();
    let required = std::env::var("KOVA_CONTAINER_E2E_REQUIRED").ok().as_deref() == Some("1");
    if !backend.is_available() {
        if required {
            panic!("container runtime '{runtime}' is required but not available");
        }
        eprintln!("skipping container backend E2E (runtime '{runtime}' unavailable)");
        return;
    }
    let req = ExecRequest {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), "echo kova-container-ok && pwd".into()],
        cwd: std::env::temp_dir(),
        env: vec![],
        timeout: Duration::from_secs(120),
    };
    let out = backend.run_command(&req).unwrap();
    assert_eq!(out.exit_code, 0, "container stderr: {}", out.stderr);
    assert!(
        out.stdout.contains("kova-container-ok"),
        "unexpected container stdout: {}",
        out.stdout
    );
    assert!(out.stdout.contains("/workspace"));
}
