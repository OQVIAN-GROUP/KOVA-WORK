use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopToolStatus {
    pub id: String,
    pub installed: bool,
    pub path: Option<String>,
    /// True only when the tool is installed AND its read-only diagnostic
    /// reported a recognized healthy status ("ok"/"healthy"/"ready"/"pass")
    /// with no failed checks. A successful process exit code alone is NOT
    /// sufficient (DeskDive can exit 0 with status "issues"), and an
    /// empty/unparseable payload is never considered healthy.
    pub doctor_ok: bool,
    /// Raw status string reported by the diagnostic (e.g. "ok", "issues"),
    /// when available.
    pub doctor_status: Option<String>,
    /// Failed diagnostic checks / actionable guidance surfaced to the UI.
    pub doctor_issues: Vec<String>,
    pub doctor_summary: Option<String>,
    /// Whether DeskDive MCP tools are discovered among globally enabled MCP
    /// servers (`extensions::discover_enabled_mcp_tools`). This is global
    /// discovery state, NOT proof that the selected run mounted those tools.
    pub mcp_discovered: bool,
    /// Installed, healthy and discovered within the run's MCP tool limit.
    /// The selected run must still mount the tools before they can be used.
    pub usable: bool,
    pub install_hint: String,
}

fn find_in_path(bin: &str) -> Option<String> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{bin}.exe"));
            if exe.is_file() {
                return Some(exe.to_string_lossy().to_string());
            }
        }
    }
    None
}

fn deskdive_in_local_appdata(local: &std::path::Path) -> Option<String> {
    let candidate = local.join("DeskDive").join("bin").join("deskdive.exe");
    candidate.is_file().then(|| candidate.to_string_lossy().into_owned())
}

fn install_hint_for(id: &str) -> String {
    if id == "deskdive" {
        if cfg!(windows) {
            "irm https://raw.githubusercontent.com/lymvista/DeskDive/main/scripts/install.ps1 | iex".to_string()
        } else {
            "curl -fsSL https://raw.githubusercontent.com/lymvista/DeskDive/main/scripts/install.sh | sh".to_string()
        }
    } else {
        "Install from https://github.com/walidboulanouar/freefall and add `freefall` to PATH".to_string()
    }
}

/// Parse a DeskDive `doctor --json` payload into (status, failed-check
/// messages). Accepts either an object with `status`/`checks`/`issues` or a
/// bare array of checks. Unknown/empty/unparseable shapes yield no status
/// and a single issue so they can never be marked healthy.
fn parse_deskdive_doctor(raw: &str) -> (Option<String>, Vec<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, vec!["empty doctor output".to_string()]);
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return (None, vec!["invalid doctor output".to_string()]);
    };
    let mut status = None;
    let mut issues = Vec::new();

    let obj = val.as_object();
    if let Some(o) = obj {
        if let Some(s) = o.get("status").and_then(|v| v.as_str()) {
            status = Some(s.to_string());
        }
        for key in ["checks", "diagnostics", "results"] {
            if let Some(arr) = o.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    let ok = item
                        .get("ok")
                        .or_else(|| item.get("passed"))
                        .or_else(|| item.get("success"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    if !ok {
                        let mut msg = item
                            .get("message")
                            .or_else(|| item.get("detail"))
                            .or_else(|| item.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("diagnostic check failed")
                            .to_string();
                        if let Some(fix) = item.get("fix").and_then(|v| v.as_str()) {
                            msg.push_str(": ");
                            msg.push_str(fix);
                        }
                        issues.push(msg);
                    }
                }
            }
        }
        for key in ["issues", "errors", "failed"] {
            if let Some(arr) = o.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        issues.push(s.to_string());
                    } else if let Some(msg) = item.get("message").and_then(|v| v.as_str()) {
                        issues.push(msg.to_string());
                    }
                }
            }
        }
        // DeskDive v0.4.2 reports a healthy doctor as `status:"ok"` with all
        // checks passing and still includes a `next_steps` hint such as
        // ["deskdive run --text-only"]. Only surface next_steps as issues when
        // the status is not recognized as healthy; otherwise they made
        // doctor_ok/usable false for a fully healthy install (Issue #395).
        let healthy_status = status.as_deref().is_some_and(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "ok" | "healthy" | "ready" | "pass" | "passed"
            )
        });
        if !healthy_status {
            if let Some(steps) = o.get("next_steps").and_then(|v| v.as_array()) {
                issues.extend(steps.iter().filter_map(|v| v.as_str().map(str::to_string)));
            }
        }
        if let Some(msg) = o.get("message").and_then(|v| v.as_str()) {
            if status.as_deref() != Some("ok")
                && status.as_deref() != Some("healthy")
                && !issues.iter().any(|i| i == msg)
            {
                issues.push(msg.to_string());
            }
        }
    } else if let Some(arr) = val.as_array() {
        for item in arr {
            let ok = item
                .get("ok")
                .or_else(|| item.get("passed"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if !ok {
                let msg = item
                    .get("message")
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("diagnostic check failed")
                    .to_string();
                issues.push(msg);
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    issues.retain(|i| seen.insert(i.clone()));

    (status, issues)
}

/// Require the DeskDive server's complete control and stop interface.
pub(crate) fn deskdive_mcp_discovered(mounted: &[crate::extensions::MountedMcpTool]) -> bool {
    ["desktop_observe", "desktop_act", "overlay_annotate", "session_status", "session_resume", "session_stop"]
        .iter()
        .all(|name| mounted.iter().any(|tool| tool.server_id.eq_ignore_ascii_case("deskdive") && tool.tool_name == *name))
}

/// Determines whether a DeskDive diagnostic is healthy. A recognized healthy
/// status is REQUIRED (no implicit pass on missing status), and there must be
/// no failed checks.
fn deskdive_healthy(exit_ok: bool, status: Option<&str>, issues: &[String]) -> bool {
    if !exit_ok {
        return false;
    }
    if !issues.is_empty() {
        return false;
    }
    match status {
        Some(s) => matches!(s.to_ascii_lowercase().as_str(), "ok" | "healthy" | "ready" | "pass" | "passed"),
        None => false,
    }
}

/// Checks whether `deskdive` or `freefall` is installed on PATH and (for
/// `deskdive`) runs the read-only `deskdive doctor --json` diagnostic.
#[tauri::command]
pub async fn desktop_control_status(id: String) -> Result<DesktopToolStatus, String> {
    crate::util::run_blocking(move || desktop_control_status_blocking(id)).await
}

const DOCTOR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

fn run_command_with_timeout(
    mut cmd: Command,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{e}"))?;
    let stdout_handle = child.stdout.take().map(|mut r| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = r.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut r| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = r.read_to_end(&mut buf);
            buf
        })
    });
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("timed out after {}s", timeout.as_secs()));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => return Err(format!("{e}")),
        }
    };
    let stdout = stdout_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let stderr = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn desktop_control_status_blocking(id: String) -> Result<DesktopToolStatus, String> {
    let bin = match id.as_str() {
        "deskdive" => "deskdive",
        "freefall" => "freefall",
        _ => return Err("unknown desktop control tool".to_string()),
    };

    let found = find_in_path(bin).or_else(|| {
        if cfg!(windows) && id == "deskdive" {
            std::env::var_os("LOCALAPPDATA").and_then(|local| deskdive_in_local_appdata(std::path::Path::new(&local)))
        } else {
            None
        }
    });
    let mut doctor_ok = false;
    let mut doctor_status = None;
    let mut doctor_issues = Vec::new();
    let mut doctor_summary = None;

    if id == "deskdive" {
        if let Some(ref exe) = found {
            let mut cmd = crate::util::no_window(Command::new(exe));
            cmd.args(["doctor", "--json"]);
            match run_command_with_timeout(cmd, DOCTOR_TIMEOUT) {
                Ok(out) => {
                    let exit_ok = out.status.success();
                    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let fallback = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let text = if !raw.is_empty() { raw } else { fallback };
                    let (status, issues) = parse_deskdive_doctor(&text);
                    doctor_status = status;
                    doctor_issues = issues;
                    doctor_ok = deskdive_healthy(exit_ok, doctor_status.as_deref(), &doctor_issues);
                    doctor_summary = Some(text.chars().take(400).collect());
                }
                Err(e) => {
                    doctor_summary = Some(format!("doctor failed: {e}"));
                    doctor_issues.push(format!("doctor failed: {e}"));
                }
            }
        }
    } else {
        // freefall has no structured doctor; treat presence as usable.
        doctor_ok = found.is_some();
    }

    // MCP tool availability is determined from globally enabled MCP server
    // discovery (extensions::discover_enabled_mcp_tools), NOT from the
    // doctor's self-report. This is global discovery state and does not prove
    // the selected KOVA run mounted those tools.
    let mcp_discovered = if id == "deskdive" && found.is_some() {
        let mounted = crate::extensions::discover_enabled_mcp_tools(
            crate::agent_engine::MAX_DYNAMIC_MCP_TOOLS,
        );
        deskdive_mcp_discovered(&mounted)
    } else {
        found.is_some()
    };

    let usable = found.is_some() && (id != "deskdive" || (doctor_ok && mcp_discovered));

    Ok(DesktopToolStatus {
        id: id.clone(),
        installed: found.is_some(),
        path: found,
        doctor_ok,
        doctor_status,
        doctor_issues,
        doctor_summary,
        mcp_discovered,
        usable,
        install_hint: install_hint_for(&id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locates_per_user_deskdive_install() {
        let dir = std::env::temp_dir().join(format!("kova-deskdive-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        assert!(deskdive_in_local_appdata(&dir).is_none());
        let exe = dir.join("DeskDive").join("bin").join("deskdive.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"test").unwrap();
        // Compare paths, not raw strings: Windows PathBuf normalizes `/` to `\`.
        assert_eq!(deskdive_in_local_appdata(&dir).as_deref().map(std::path::Path::new), Some(exe.as_path()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn discovery_requires_desktop_and_safety_tools_from_deskdive() {
        let tools = |server: &str| {
            ["desktop_observe", "desktop_act", "overlay_annotate", "session_status", "session_resume", "session_stop"]
                .iter()
                .map(|name| crate::extensions::MountedMcpTool {
                    fn_name: name.to_string(),
                    server_id: server.to_string(),
                    tool_name: name.to_string(),
                    description: String::new(),
                    input_schema: None,
                })
                .collect::<Vec<_>>()
        };
        assert!(!deskdive_mcp_discovered(&[]));
        assert!(!deskdive_mcp_discovered(&tools("freefall")));
        assert!(!deskdive_mcp_discovered(&tools("not-deskdive")));
        let mut partial = tools("deskdive");
        partial.pop();
        assert!(!deskdive_mcp_discovered(&partial));
        assert!(deskdive_mcp_discovered(&tools("deskdive")));
    }

    #[test]
    fn healthy_doctor_requires_recognized_status_and_no_issues() {
        let (status, issues) = parse_deskdive_doctor(r#"{"status":"ok"}"#);
        assert_eq!(status.as_deref(), Some("ok"));
        assert!(issues.is_empty());
        assert!(deskdive_healthy(true, status.as_deref(), &issues));

        // Exit 0 but status "issues" with a failed check must NOT be ready.
        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"issues","checks":[{"name":"x11_frame","ok":false,"message":"black frame; try --session wayland"}]}"#,
        );
        assert_eq!(status.as_deref(), Some("issues"));
        assert_eq!(issues, vec!["black frame; try --session wayland".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        // A payload without a recognized status (e.g. {}) is never healthy.
        let (status, issues) = parse_deskdive_doctor(r#"{}"#);
        assert!(status.is_none());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        // Exit code nonzero fails regardless.
        assert!(!deskdive_healthy(false, Some("ok"), &[]));
    }

    #[test]
    fn top_level_issues_are_surfaced() {
        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"issues","issues":["X11 image check reported a black frame"]}"#,
        );
        assert_eq!(issues, vec!["X11 image check reported a black frame".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

    #[test]
    fn failed_doctor_checks_surface_session_guidance() {
        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"issues","checks":[{"name":"X11 image","detail":"black frame","fix":"use --session wayland","ok":false}],"next_steps":["use --session wayland"]}"#,
        );
        assert_eq!(status.as_deref(), Some("issues"));
        assert_eq!(
            issues,
            vec!["black frame: use --session wayland", "use --session wayland"]
        );
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

    #[test]
    fn healthy_doctor_next_steps_are_hints_not_issues() {
        // DeskDive v0.4.2 `doctor --json` on a healthy install: every check ok,
        // status "ok", and a next_steps hint that must not mark the tool unhealthy.
        let (status, issues) = parse_deskdive_doctor(
            r#"{"checks":[{"detail":"available","fix":null,"name":"Input injection","ok":true},{"detail":"active","fix":null,"name":"Physical input monitoring","ok":true}],"next_steps":["deskdive run --text-only"],"status":"ok"}"#,
        );
        assert_eq!(status.as_deref(), Some("ok"));
        assert!(issues.is_empty(), "next_steps must not be issues when healthy: {issues:?}");
        assert!(deskdive_healthy(true, status.as_deref(), &issues));

        // A non-healthy status still surfaces next_steps as guidance.
        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"needs_setup","checks":[],"next_steps":["deskdive register"]}"#,
        );
        assert_eq!(issues, vec!["deskdive register"]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

    #[test]
    fn empty_or_invalid_doctor_output_is_not_ready() {
        let (status, issues) = parse_deskdive_doctor("");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        let (status, issues) = parse_deskdive_doctor("not json");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

}
