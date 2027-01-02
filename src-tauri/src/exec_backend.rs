//! Pluggable `ExecutionBackend` abstraction decoupling workspace preparation,
//! command execution, and cleanup across local, git-worktree, and container
//! runtimes.

use crate::util::{no_window, now_epoch_ms, sanitized_appimage_env};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionBackendKind {
    Local,
    Worktree,
    Container,
}

#[derive(Clone, Debug)]
pub struct ExecRequest {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub backend: ExecutionBackendKind,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceHandle {
    pub path: PathBuf,
    pub branch: Option<String>,
    pub repo_root: PathBuf,
    pub backend: ExecutionBackendKind,
    pub ephemeral: bool,
}

pub trait ExecutionBackend: Send + Sync {
    fn kind(&self) -> ExecutionBackendKind;
    fn is_available(&self) -> bool;
    fn prepare_workspace(&self, repo_root: &Path, label: &str) -> Result<WorkspaceHandle, String>;
    fn run_command(&self, req: &ExecRequest) -> Result<ExecOutput, String>;
    fn cleanup_workspace(&self, handle: &WorkspaceHandle) -> Result<(), String>;
}

fn apply_sanitized_env(cmd: &mut Command) {
    for (k, v) in sanitized_appimage_env() {
        match v {
            Some(val) => {
                cmd.env(k, val);
            }
            None => {
                cmd.env_remove(k);
            }
        }
    }
}

fn find_on_path(binary: &str) -> bool {
    let mut cmd = no_window(Command::new(binary));
    apply_sanitized_env(&mut cmd);
    cmd.arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok()
}

fn sanitize_label(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = clean.trim_matches('-');
    if trimmed.is_empty() {
        "task".to_string()
    } else {
        trimmed.chars().take(40).collect()
    }
}

fn run_command_with_timeout(
    mut cmd: Command,
    program: &str,
    timeout: Duration,
    backend: ExecutionBackendKind,
) -> Result<ExecOutput, String> {
    use std::io::Read;
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to execute '{program}': {e}"))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if !timeout.is_zero() && start.elapsed() >= timeout {
                    #[cfg(windows)]
                    {
                        let pid = child.id();
                        let _ = no_window(Command::new("taskkill"))
                            .args(["/F", "/T", "/PID", &pid.to_string()])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    // Detach reader threads instead of joining so orphaned grandchildren
                    // holding inherited pipe handles can never stall timeout return.
                    drop(stdout_handle);
                    drop(stderr_handle);
                    return Err(format!(
                        "command '{program}' timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed waiting for '{program}': {e}"));
            }
        }
    };
    let stdout_bytes = stdout_handle.join().unwrap_or_default();
    let stderr_bytes = stderr_handle.join().unwrap_or_default();
    Ok(ExecOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&stdout_bytes).to_string(),
        stderr: String::from_utf8_lossy(&stderr_bytes).to_string(),
        backend,
    })
}

/// Runs commands directly in the local workspace using sanitized AppImage env.
pub struct LocalBackend;

impl ExecutionBackend for LocalBackend {
    fn kind(&self) -> ExecutionBackendKind {
        ExecutionBackendKind::Local
    }

    fn is_available(&self) -> bool {
        true
    }

    fn prepare_workspace(&self, repo_root: &Path, _label: &str) -> Result<WorkspaceHandle, String> {
        Ok(WorkspaceHandle {
            path: repo_root.to_path_buf(),
            branch: None,
            repo_root: repo_root.to_path_buf(),
            backend: ExecutionBackendKind::Local,
            ephemeral: false,
        })
    }

    fn run_command(&self, req: &ExecRequest) -> Result<ExecOutput, String> {
        let mut cmd = no_window(Command::new(&req.program));
        apply_sanitized_env(&mut cmd);
        cmd.args(&req.args)
            .current_dir(&req.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &req.env {
            cmd.env(k, v);
        }
        run_command_with_timeout(cmd, &req.program, req.timeout, ExecutionBackendKind::Local)
    }

    fn cleanup_workspace(&self, _handle: &WorkspaceHandle) -> Result<(), String> {
        Ok(())
    }
}

/// Runs commands inside an isolated git worktree created under `.kova-worktrees/`.
pub struct WorktreeBackend;

impl ExecutionBackend for WorktreeBackend {
    fn kind(&self) -> ExecutionBackendKind {
        ExecutionBackendKind::Worktree
    }

    fn is_available(&self) -> bool {
        find_on_path("git")
    }

    fn prepare_workspace(&self, repo_root: &Path, label: &str) -> Result<WorkspaceHandle, String> {
        let slug = sanitize_label(label);
        let ts = now_epoch_ms();
        let branch = format!("kova-exec/{slug}-{ts}");
        let wt_dir = repo_root
            .join(".kova-worktrees")
            .join(format!("{slug}-{ts}"));
        if let Some(parent) = wt_dir.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create worktrees dir: {e}"))?;
        }
        let mut cmd = no_window(Command::new("git"));
        apply_sanitized_env(&mut cmd);
        let out = cmd
            .current_dir(repo_root)
            .args([
                "worktree",
                "add",
                "-b",
                &branch,
                &wt_dir.to_string_lossy(),
                "HEAD",
            ])
            .output()
            .map_err(|e| format!("failed to spawn git worktree add: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "git worktree add failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(WorkspaceHandle {
            path: wt_dir,
            branch: Some(branch),
            repo_root: repo_root.to_path_buf(),
            backend: ExecutionBackendKind::Worktree,
            ephemeral: true,
        })
    }

    fn run_command(&self, req: &ExecRequest) -> Result<ExecOutput, String> {
        let mut out = LocalBackend.run_command(req)?;
        out.backend = ExecutionBackendKind::Worktree;
        Ok(out)
    }

    fn cleanup_workspace(&self, handle: &WorkspaceHandle) -> Result<(), String> {
        if !handle.ephemeral {
            return Ok(());
        }
        let mut rm = no_window(Command::new("git"));
        apply_sanitized_env(&mut rm);
        let _ = rm
            .current_dir(&handle.repo_root)
            .args(["worktree", "remove", "--force", &handle.path.to_string_lossy()])
            .output();
        if let Some(branch) = &handle.branch {
            let mut br = no_window(Command::new("git"));
            apply_sanitized_env(&mut br);
            let _ = br
                .current_dir(&handle.repo_root)
                .args(["branch", "-D", branch])
                .output();
        }
        Ok(())
    }
}

/// Curated container image profile shipped with KOVA.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerImageProfile {
    pub id: String,
    pub label: String,
    pub image: String,
    pub description: String,
    pub default_program: String,
    pub network_none: bool,
    pub read_only_root: bool,
}

fn profile(
    id: &str,
    label: &str,
    image: &str,
    description: &str,
    default_program: &str,
) -> ContainerImageProfile {
    ContainerImageProfile {
        id: id.to_string(),
        label: label.to_string(),
        image: image.to_string(),
        description: description.to_string(),
        default_program: default_program.to_string(),
        network_none: true,
        read_only_root: true,
    }
}

/// Curated, hardened container image profiles (Issue #507).
pub fn container_image_profiles() -> Vec<ContainerImageProfile> {
    vec![
        profile(
            "alpine",
            "Alpine (minimal)",
            "alpine:3.20",
            "Tiny hardened musl image for quick shell utilities.",
            "/bin/sh",
        ),
        profile(
            "debian",
            "Debian Bookworm",
            "debian:bookworm-slim",
            "GNU userland baseline with glibc.",
            "/bin/sh",
        ),
        profile(
            "ubuntu",
            "Ubuntu 24.04",
            "ubuntu:24.04",
            "Familiar Ubuntu LTS toolchain image.",
            "/bin/sh",
        ),
        profile(
            "node",
            "Node.js 22",
            "node:22-bookworm-slim",
            "Node.js 22 LTS + npm on Debian Bookworm slim.",
            "node",
        ),
        profile(
            "rust",
            "Rust stable",
            "rust:1-slim-bookworm",
            "Rust/Cargo stable toolchain on Debian Bookworm slim.",
            "cargo",
        ),
        profile(
            "python",
            "Python 3.12",
            "python:3.12-slim",
            "Python 3.12 slim runtime for scripts and tooling.",
            "python3",
        ),
    ]
}

fn normalize_profile_id(raw: &str) -> String {
    let id = raw.trim().to_ascii_lowercase().replace('_', "-");
    match id.as_str() {
        "minimal" | "alpine3.20" => "alpine".to_string(),
        "bookworm" | "base" => "debian".to_string(),
        "node-22" | "nodejs" => "node".to_string(),
        "rust-stable" | "rust-1" => "rust".to_string(),
        "python-3.12" | "python3" => "python".to_string(),
        other => other.to_string(),
    }
}

pub fn container_image_profile(id: &str) -> Option<ContainerImageProfile> {
    let wanted = normalize_profile_id(id);
    container_image_profiles()
        .into_iter()
        .find(|p| p.id == wanted)
}

/// Hardened container backend supporting Docker or Podman.
pub struct ContainerBackend {
    pub runtime: String,
    pub image: String,
    pub network_none: bool,
    pub read_only_root: bool,
}

impl Default for ContainerBackend {
    fn default() -> Self {
        Self {
            runtime: "docker".to_string(),
            image: "alpine:3.20".to_string(),
            network_none: true,
            read_only_root: true,
        }
    }
}

impl ContainerBackend {
    pub fn from_profile(profile_id: &str, runtime: Option<String>) -> Result<Self, String> {
        let p = container_image_profile(profile_id)
            .ok_or_else(|| format!("unknown container image profile '{profile_id}'"))?;
        let backend = Self {
            runtime: runtime
                .map(|r| r.trim().to_ascii_lowercase())
                .filter(|r| !r.is_empty())
                .unwrap_or_else(|| "docker".to_string()),
            image: p.image,
            network_none: p.network_none,
            read_only_root: p.read_only_root,
        };
        backend.validate()?;
        Ok(backend)
    }

    /// Builds the effective container backend from user-configurable settings.
    pub fn from_settings(settings: &crate::config::AppSettings) -> Result<Self, String> {
        let p = container_image_profile(&settings.container_profile)
            .ok_or_else(|| format!("unknown container image profile '{}'", settings.container_profile))?;
        let custom = settings.container_image.trim();
        let backend = Self {
            runtime: settings.container_runtime.trim().to_ascii_lowercase(),
            image: if custom.is_empty() { p.image } else { custom.to_string() },
            network_none: settings.container_network_none,
            read_only_root: settings.container_read_only_root,
        };
        backend.validate()?;
        Ok(backend)
    }

    pub fn profile_id(&self) -> Option<String> {
        container_image_profiles()
            .into_iter()
            .find(|p| p.image == self.image)
            .map(|p| p.id)
    }

    fn validate(&self) -> Result<(), String> {
        if !matches!(self.runtime.as_str(), "docker" | "podman") {
            return Err(format!(
                "unsupported container runtime '{}' (expected docker or podman)",
                self.runtime
            ));
        }
        let img = self.image.trim();
        if img.is_empty()
            || img.len() > 128
            || img.starts_with('-')
            || !img
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '/' | '_' | '-'))
        {
            return Err(format!("invalid container image reference '{img}'"));
        }
        Ok(())
    }

    pub fn build_container_args(&self, req: &ExecRequest) -> Result<Vec<String>, String> {
        self.validate()?;
        if req.program.trim().is_empty() || req.program.starts_with('-') {
            return Err("invalid container command program".into());
        }
        let mut args = vec!["run".to_string(), "--rm".to_string()];
        if self.network_none {
            args.push("--network".to_string());
            args.push("none".to_string());
        }
        if self.read_only_root {
            args.push("--read-only".to_string());
        }
        args.push("--workdir".to_string());
        args.push("/workspace".to_string());
        args.push("-v".to_string());
        args.push(format!("{}:/workspace", req.cwd.to_string_lossy()));
        for (k, v) in &req.env {
            args.push("-e".to_string());
            args.push(format!("{k}={v}"));
        }
        args.push(self.image.clone());
        args.push(req.program.clone());
        args.extend(req.args.iter().cloned());
        Ok(args)
    }
}

impl ExecutionBackend for ContainerBackend {
    fn kind(&self) -> ExecutionBackendKind {
        ExecutionBackendKind::Container
    }

    fn is_available(&self) -> bool {
        self.validate().is_ok() && find_on_path(&self.runtime)
    }

    fn prepare_workspace(&self, repo_root: &Path, _label: &str) -> Result<WorkspaceHandle, String> {
        self.validate()?;
        Ok(WorkspaceHandle {
            path: repo_root.to_path_buf(),
            branch: None,
            repo_root: repo_root.to_path_buf(),
            backend: ExecutionBackendKind::Container,
            ephemeral: false,
        })
    }

    fn run_command(&self, req: &ExecRequest) -> Result<ExecOutput, String> {
        let args = self.build_container_args(req)?;
        let mut cmd = no_window(Command::new(&self.runtime));
        apply_sanitized_env(&mut cmd);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        run_command_with_timeout(cmd, &self.runtime, req.timeout, ExecutionBackendKind::Container)
    }

    fn cleanup_workspace(&self, _handle: &WorkspaceHandle) -> Result<(), String> {
        Ok(())
    }
}

pub fn resolve_execution_backend(kind: ExecutionBackendKind) -> Box<dyn ExecutionBackend> {
    match kind {
        ExecutionBackendKind::Local => Box::new(LocalBackend),
        ExecutionBackendKind::Worktree => Box::new(WorktreeBackend),
        ExecutionBackendKind::Container => Box::new(ContainerBackend::default()),
    }
}

pub fn resolve_execution_backend_with_settings(
    kind: ExecutionBackendKind,
    settings: &crate::config::AppSettings,
) -> Box<dyn ExecutionBackend> {
    match kind {
        ExecutionBackendKind::Container => match ContainerBackend::from_settings(settings) {
            Ok(backend) => Box::new(backend),
            Err(_) => Box::new(ContainerBackend::default()),
        },
        other => resolve_execution_backend(other),
    }
}

#[tauri::command]
pub fn engine_container_profiles() -> Vec<ContainerImageProfile> {
    container_image_profiles()
}

#[tauri::command]
pub fn engine_execution_backends() -> Vec<serde_json::Value> {
    let settings = crate::config::settings_get().ok();
    [
        ExecutionBackendKind::Local,
        ExecutionBackendKind::Worktree,
        ExecutionBackendKind::Container,
    ]
    .into_iter()
    .map(|kind| {
        let (backend, extra) = if kind == ExecutionBackendKind::Container {
            let configured = settings
                .as_ref()
                .and_then(|s| ContainerBackend::from_settings(s).ok())
                .unwrap_or_default();
            let extra = serde_json::json!({
                "runtime": configured.runtime,
                "profile": configured.profile_id(),
                "image": configured.image,
                "networkNone": configured.network_none,
                "readOnlyRoot": configured.read_only_root,
                "profiles": container_image_profiles(),
            });
            (Box::new(configured) as Box<dyn ExecutionBackend>, Some(extra))
        } else {
            (resolve_execution_backend(kind), None)
        };
        let mut row = serde_json::json!({
            "kind": kind,
            "available": backend.is_available(),
        });
        if let (Some(obj), Some(extra)) = (row.as_object_mut(), extra) {
            if let Some(extra_obj) = extra.as_object() {
                for (k, v) in extra_obj {
                    obj.insert(k.clone(), v.clone());
                }
            }
        }
        row
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_backend_executes_command() {
        let backend = LocalBackend;
        assert!(backend.is_available());
        let out = backend
            .run_command(&ExecRequest {
                program: if cfg!(windows) { "cmd" } else { "echo" }.into(),
                args: if cfg!(windows) {
                    vec!["/C".into(), "echo".into(), "kova-ok".into()]
                } else {
                    vec!["kova-ok".into()]
                },
                cwd: std::env::temp_dir(),
                env: vec![],
                timeout: Duration::from_secs(5),
            })
            .unwrap();
        assert_eq!(out.exit_code, 0);
        assert!(out.stdout.contains("kova-ok"));
        assert_eq!(out.backend, ExecutionBackendKind::Local);
    }

    #[test]
    fn local_backend_enforces_command_timeout() {
        let start = std::time::Instant::now();
        let err = LocalBackend
            .run_command(&ExecRequest {
                program: if cfg!(windows) { "ping" } else { "sleep" }.into(),
                args: if cfg!(windows) {
                    vec!["-n".into(), "6".into(), "127.0.0.1".into()]
                } else {
                    vec!["5".into()]
                },
                cwd: std::env::temp_dir(),
                env: vec![],
                timeout: Duration::from_millis(150),
            })
            .unwrap_err();
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn container_backend_builds_hardened_args_and_rejects_flag_injection() {
        let cb = ContainerBackend::default();
        let req = ExecRequest {
            program: "ls".into(),
            args: vec!["-la".into()],
            cwd: PathBuf::from("/tmp/repo"),
            env: vec![("FOO".into(), "bar".into())],
            timeout: Duration::from_secs(10),
        };
        let args = cb.build_container_args(&req).unwrap();
        assert!(args.contains(&"--network".to_string()));
        assert!(args.contains(&"none".to_string()));
        assert!(args.contains(&"--read-only".to_string()));
        assert!(args.contains(&"/tmp/repo:/workspace".to_string()));

        let bad_img = ContainerBackend {
            image: "--privileged".into(),
            ..Default::default()
        };
        assert!(bad_img.build_container_args(&req).is_err());

        let bad_rt = ContainerBackend {
            runtime: "sh".into(),
            ..Default::default()
        };
        assert!(bad_rt.build_container_args(&req).is_err());
    }

    #[test]
    fn curated_container_profiles_and_settings_defaults_work() {
        let profiles = container_image_profiles();
        assert!(profiles.len() >= 6);
        let ids: Vec<&str> = profiles.iter().map(|p| p.id.as_str()).collect();
        for expected in ["alpine", "debian", "ubuntu", "node", "rust", "python"] {
            assert!(ids.contains(&expected), "missing profile {expected}");
        }
        let node = container_image_profile("node-22").unwrap();
        assert_eq!(node.id, "node");
        assert_eq!(node.image, "node:22-bookworm-slim");
        assert!(node.network_none && node.read_only_root);

        let backend = ContainerBackend::from_profile("rust", Some("podman".into())).unwrap();
        assert_eq!(backend.runtime, "podman");
        assert_eq!(backend.image, "rust:1-slim-bookworm");
        assert_eq!(backend.profile_id().as_deref(), Some("rust"));

        let settings = crate::config::AppSettings {
            container_runtime: "podman".into(),
            container_profile: "python".into(),
            container_image: "ghcr.io/example/custom:1.2".into(),
            container_network_none: false,
            ..Default::default()
        };
        let configured = ContainerBackend::from_settings(&settings).unwrap();
        assert_eq!(configured.runtime, "podman");
        assert_eq!(configured.image, "ghcr.io/example/custom:1.2");
        assert!(!configured.network_none);
        assert!(configured.read_only_root);
        assert_eq!(configured.profile_id(), None);

        assert!(ContainerBackend::from_profile("does-not-exist", None).is_err());
    }

    #[test]
    fn resolve_backend_factory_matches_kind() {
        assert_eq!(
            resolve_execution_backend(ExecutionBackendKind::Local).kind(),
            ExecutionBackendKind::Local
        );
        assert_eq!(
            resolve_execution_backend(ExecutionBackendKind::Worktree).kind(),
            ExecutionBackendKind::Worktree
        );
        assert_eq!(
            resolve_execution_backend(ExecutionBackendKind::Container).kind(),
            ExecutionBackendKind::Container
        );
    }
}
