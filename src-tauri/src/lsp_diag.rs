//! Normalized LSP-style Compiler Diagnostics Runner.
//!
//! Runs lightweight local toolchain checks (`cargo check --message-format=short`,
//! `tsc --noEmit`, `ruff check --output-format concise`, `pyright --outputjson`)
//! inside `repo_cwd` and parses line-accurate diagnostics into a uniform JSON
//! shape so agents fix real compiler errors instead of guessing.

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::process::Command;

const MAX_DIAGNOSTICS: usize = 500;
const DIAG_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

fn run_diag_cmd(mut cmd: Command) -> Option<std::process::Output> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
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
                if start.elapsed() >= DIAG_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    };
    let stdout = stdout_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let stderr = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    Some(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Splits a diagnostic line into `(file, line, column, message)` while
/// preserving a leading Windows drive prefix like `C:\...` or `D:/...`.
fn split_file_line_col_msg(t: &str) -> Option<(String, usize, usize, String)> {
    let bytes = t.as_bytes();
    let (prefix, rest) = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (&t[..2], &t[2..])
    } else {
        ("", t)
    };
    let mut parts = rest.splitn(4, ':');
    let file_part = parts.next()?;
    let ln_str = parts.next()?;
    let col_str = parts.next()?;
    let msg = parts.next()?;
    let line_no = ln_str.trim().parse::<usize>().ok()?;
    let col_no = col_str.trim().parse::<usize>().unwrap_or(1);
    Some((
        format!("{prefix}{}", file_part.trim()).replace('\\', "/"),
        line_no,
        col_no,
        msg.trim().chars().take(240).collect(),
    ))
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnostic {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub severity: String, // error | warning
    pub message: String,
    pub source: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsReport {
    pub ok: bool,
    pub repo_cwd: String,
    pub tools_run: Vec<String>,
    pub tools_skipped: Vec<String>,
    pub error_count: usize,
    pub warning_count: usize,
    pub diagnostics: Vec<LspDiagnostic>,
}

/// Parses `cargo check --message-format=short` lines:
/// `src/foo.rs:12:5: error[E0425]: cannot find value`
pub fn parse_cargo_short(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let severity = if t.contains(": error") {
            "error"
        } else if t.contains(": warning") {
            "warning"
        } else {
            continue;
        };
        let Some((file, line_no, col_no, message)) = split_file_line_col_msg(t) else {
            continue;
        };
        hits.push(LspDiagnostic {
            file,
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message,
            source: "rustc".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Parses `tsc --noEmit` lines:
/// `src/App.tsx(14,7): error TS2322: Type 'number' is not assignable...`
pub fn parse_tsc_output(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let Some((head, msg_part)) = t.split_once("): error ") else {
            continue;
        };
        let Some((file, coords)) = head.rsplit_once('(') else {
            continue;
        };
        let mut num_parts = coords.split(',');
        let line_no = num_parts
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        let col_no = num_parts
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        hits.push(LspDiagnostic {
            file: file.trim().replace('\\', "/"),
            line: line_no,
            column: col_no,
            severity: "error".to_string(),
            message: msg_part.trim().chars().take(240).collect(),
            source: "tsc".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

fn run_cargo_diag(root: &Path) -> Option<(bool, Vec<LspDiagnostic>)> {
    let manifest = if root.join("src-tauri/Cargo.toml").is_file() {
        root.join("src-tauri/Cargo.toml")
    } else if root.join("Cargo.toml").is_file() {
        root.join("Cargo.toml")
    } else {
        return None;
    };
    let mut cmd = crate::util::no_window(Command::new("cargo"));
    cmd.args([
        "check",
        "--manifest-path",
        &manifest.to_string_lossy(),
        "--message-format=short",
    ])
    .current_dir(root);
    let out = run_diag_cmd(cmd)?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Some((out.status.success(), parse_cargo_short(&combined)))
}

fn run_tsc_diag(root: &Path) -> Option<(bool, Vec<LspDiagnostic>)> {
    let project_dir = if root.join("frontend-upgrade/tsconfig.json").is_file() {
        root.join("frontend-upgrade")
    } else if root.join("tsconfig.json").is_file() {
        root.to_path_buf()
    } else {
        return None;
    };
    // Windows: `npx` is a .cmd/.ps1 shim that CreateProcess cannot spawn
    // directly, so prefer the project's local TypeScript compiler via node,
    // then fall back to npx.cmd / npx.
    let tsc_js = project_dir
        .join("node_modules")
        .join("typescript")
        .join("bin")
        .join("tsc");
    let npx_bin = if cfg!(windows) { "npx.cmd" } else { "npx" };
    let out = if tsc_js.is_file() {
        let mut cmd = crate::util::no_window(Command::new("node"));
        cmd.args([tsc_js.to_string_lossy().as_ref(), "--noEmit"])
            .current_dir(&project_dir);
        run_diag_cmd(cmd).or_else(|| {
            let mut fallback = crate::util::no_window(Command::new(npx_bin));
            fallback
                .args(["--no-install", "tsc", "--noEmit"])
                .current_dir(&project_dir);
            run_diag_cmd(fallback)
        })?
    } else {
        let mut cmd = crate::util::no_window(Command::new(npx_bin));
        cmd.args(["--no-install", "tsc", "--noEmit"])
            .current_dir(&project_dir);
        run_diag_cmd(cmd)?
    };
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Some((out.status.success(), parse_tsc_output(&combined)))
}

/// Parses `ruff check --output-format concise` lines:
/// `evals/run.py:12:5: F821 Undefined name 'foo'`
pub fn parse_ruff_concise(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let Some((file, line_no, col_no, msg_trim)) = split_file_line_col_msg(t) else {
            continue;
        };
        if msg_trim.is_empty() {
            continue;
        }
        let code = msg_trim.split_whitespace().next().unwrap_or("");
        let severity = if matches!(code, "E999" | "F821" | "F822" | "F823")
            || msg_trim.contains("invalid-syntax")
            || msg_trim.contains("SyntaxError")
        {
            "error"
        } else {
            "warning"
        };
        hits.push(LspDiagnostic {
            file,
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message: msg_trim,
            source: "ruff".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Parses `pyright --outputjson` stdout into normalized diagnostics.
pub fn parse_pyright_json(output: &str) -> Vec<LspDiagnostic> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(output) else {
        return Vec::new();
    };
    let Some(arr) = val.get("generalDiagnostics").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for item in arr {
        let file = item
            .get("file")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .replace('\\', "/");
        let start = item.get("range").and_then(|r| r.get("start"));
        let line_no = start
            .and_then(|s| s.get("line"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize + 1)
            .unwrap_or(1);
        let col_no = start
            .and_then(|s| s.get("character"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize + 1)
            .unwrap_or(1);
        let sev_raw = item
            .get("severity")
            .and_then(|v| v.as_str())
            .unwrap_or("warning");
        let severity = if sev_raw.eq_ignore_ascii_case("error") {
            "error"
        } else {
            "warning"
        };
        let message = item
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(240)
            .collect::<String>();
        if file.is_empty() || message.is_empty() {
            continue;
        }
        hits.push(LspDiagnostic {
            file,
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message,
            source: "pyright".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Fast zero-subprocess parser that extracts structured diagnostics from a
/// captured compiler/linter error excerpt (rustc, tsc, ruff, or pyright JSON).
pub fn parse_error_excerpt(raw: &str) -> Vec<LspDiagnostic> {
    let mut out = parse_cargo_short(raw);
    if out.is_empty() {
        out = parse_tsc_output(raw);
    }
    if out.is_empty() && raw.trim_start().starts_with('{') {
        out = parse_pyright_json(raw);
    }
    if out.is_empty() {
        out = parse_ruff_concise(raw);
    }
    out.truncate(MAX_DIAGNOSTICS);
    out
}

/// Filters diagnostics by optional relative file substring and severity (`error` | `warning` | `all`).
pub fn filter_diagnostics(
    diags: Vec<LspDiagnostic>,
    file_filter: Option<&str>,
    severity_filter: Option<&str>,
) -> Vec<LspDiagnostic> {
    let file_q = file_filter
        .map(|s| s.trim().replace('\\', "/").to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let sev_q = severity_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "all");
    diags
        .into_iter()
        .filter(|d| {
            let file_ok = file_q
                .as_deref()
                .is_none_or(|q| d.file.to_ascii_lowercase().contains(q));
            let sev_ok = sev_q
                .as_deref()
                .is_none_or(|s| d.severity.eq_ignore_ascii_case(s));
            file_ok && sev_ok
        })
        .collect()
}

fn has_python_files(root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if matches!(name, ".git" | "node_modules" | "target" | "dist" | "__pycache__") {
            continue;
        }
        if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("py") {
            return true;
        }
        if path.is_dir() {
            if let Ok(sub) = fs::read_dir(&path) {
                if sub
                    .filter_map(|e| e.ok())
                    .any(|s| s.path().extension().and_then(|e| e.to_str()) == Some("py"))
                {
                    return true;
                }
            }
        }
    }
    false
}

fn run_python_diag(root: &Path) -> Option<(String, bool, Vec<LspDiagnostic>)> {
    if !has_python_files(root) {
        return None;
    }
    let mut ruff_cmd = crate::util::no_window(Command::new("ruff"));
    ruff_cmd
        .args(["check", "--output-format", "concise", "."])
        .current_dir(root);
    if let Some(out) = run_diag_cmd(ruff_cmd) {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return Some(("ruff".to_string(), out.status.success(), parse_ruff_concise(&combined)));
    }
    let mut pyright_cmd = crate::util::no_window(Command::new("pyright"));
    pyright_cmd.args(["--outputjson"]).current_dir(root);
    if let Some(out) = run_diag_cmd(pyright_cmd) {
        let stdout = String::from_utf8_lossy(&out.stdout);
        return Some(("pyright".to_string(), out.status.success(), parse_pyright_json(&stdout)));
    }
    None
}

pub(crate) fn run_lsp_diagnostics_with_trusted(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
    trusted: &[String],
) -> Result<LspDiagnosticsReport, String> {
    // Subprocess trust gate (#198): `cargo check` (build.rs), `node tsc`,
    // `ruff`, and `pyright` can execute repo-controlled config/build code, so
    // require explicit allowlisting in `trusted-repos.json` just like `harness_verify`.
    let root = crate::harness::resolve_trusted_repo_with_list(repo_cwd, trusted)?;
    // Windows: fs::canonicalize returns verbatim paths (`\\?\C:\...`) which
    // break child tools that realpath their arguments (node/tsc dies with
    // EISDIR on 'C:' and produces no diagnostics). Strip the prefix so
    // subprocesses (cargo/node/ruff) receive ordinary absolute paths.
    let root = crate::harness::strip_windows_verbatim(&root);
    let mode = lang.unwrap_or_else(|| "all".to_string()).to_ascii_lowercase();
    let mut tools_run = Vec::new();
    let mut tools_skipped = Vec::new();
    let mut diagnostics = Vec::new();
    let mut all_ok = true;

    if mode == "all" || mode == "rust" || mode == "rs" {
        match run_cargo_diag(&root) {
            Some((ok, mut diags)) => {
                tools_run.push("rustc".to_string());
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("rustc".to_string()),
        }
    }
    if mode == "all" || mode == "ts" || mode == "typescript" {
        match run_tsc_diag(&root) {
            Some((ok, mut diags)) => {
                tools_run.push("tsc".to_string());
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("tsc".to_string()),
        }
    }
    if mode == "all" || mode == "py" || mode == "python" {
        match run_python_diag(&root) {
            Some((tool, ok, mut diags)) => {
                tools_run.push(tool);
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("python".to_string()),
        }
    }

    let mut diagnostics = filter_diagnostics(
        diagnostics,
        file_filter.as_deref(),
        severity_filter.as_deref(),
    );
    diagnostics.truncate(MAX_DIAGNOSTICS);
    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics.iter().filter(|d| d.severity == "warning").count();

    Ok(LspDiagnosticsReport {
        ok: all_ok && error_count == 0,
        repo_cwd: root.to_string_lossy().to_string(),
        tools_run,
        tools_skipped,
        error_count,
        warning_count,
        diagnostics,
    })
}

/// Runs available local compiler checks (`rust`, `ts`, `python`, or `all`) ONLY
/// inside explicitly trusted repositories (`trusted-repos.json`), returning
/// normalized line-accurate diagnostics capped at 60 items.
#[tauri::command]
pub async fn harness_lsp_diagnostics(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
) -> Result<LspDiagnosticsReport, String> {
    crate::util::run_blocking(move || harness_lsp_diagnostics_blocking(repo_cwd, lang, file_filter, severity_filter)).await
}

pub fn harness_lsp_diagnostics_blocking(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
) -> Result<LspDiagnosticsReport, String> {
    let trusted = crate::harness::read_trusted_repos()?;
    run_lsp_diagnostics_with_trusted(repo_cwd, lang, file_filter, severity_filter, &trusted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cargo_short_and_tsc_diagnostics() {
        let cargo = "src/lib.rs:42:9: error[E0425]: cannot find value `foo`\n\
                     src/main.rs:7:1: warning: unused import\n";
        let cd = parse_cargo_short(cargo);
        assert_eq!(cd.len(), 2);
        assert_eq!(cd[0].file, "src/lib.rs");
        assert_eq!(cd[0].line, 42);
        assert_eq!(cd[0].column, 9);
        assert_eq!(cd[0].severity, "error");
        assert_eq!(cd[1].severity, "warning");

        let tsc = "src/screens/RelayChat.tsx(18,4): error TS2322: Type 'number' is not assignable to type 'string'.\n";
        let td = parse_tsc_output(tsc);
        assert_eq!(td.len(), 1);
        assert_eq!(td[0].file, "src/screens/RelayChat.tsx");
        assert_eq!(td[0].line, 18);
        assert_eq!(td[0].column, 4);
        assert_eq!(td[0].source, "tsc");
    }

    #[test]
    fn parses_ruff_pyright_and_filters_by_file_and_severity() {
        let ruff = "evals/check.py:12:5: F821 Undefined name `foo`\n\
                    evals/check.py:20:1: E501 Line too long\n";
        let rd = parse_ruff_concise(ruff);
        assert_eq!(rd.len(), 2);
        assert_eq!(rd[0].severity, "error");
        assert_eq!(rd[0].source, "ruff");
        assert_eq!(rd[1].severity, "warning");

        let pyright = r#"{"generalDiagnostics":[{"file":"scripts/bot.py","severity":"error","message":"Cannot assign int to str","range":{"start":{"line":4,"character":2}}}]}"#;
        let pd = parse_pyright_json(pyright);
        assert_eq!(pd.len(), 1);
        assert_eq!(pd[0].line, 5);
        assert_eq!(pd[0].column, 3);
        assert_eq!(pd[0].source, "pyright");

        let excerpt = parse_error_excerpt(ruff);
        assert_eq!(excerpt.len(), 2);
        let errors_only = filter_diagnostics(excerpt, Some("check.py"), Some("error"));
        assert_eq!(errors_only.len(), 1);
        assert_eq!(errors_only[0].line, 12);
    }

    #[test]
    fn lsp_diagnostics_rejects_untrusted_repo_before_spawning_toolchains() {
        let dir = std::env::temp_dir().join(format!(
            "kova-lsp-untrusted-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        let err = run_lsp_diagnostics_with_trusted(
            Some(dir.to_string_lossy().to_string()),
            Some("all".to_string()),
            None,
            None,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("repository is not trusted"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lsp_content_length_framing_round_trips() {
        let msg = serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" });
        let mut buf = Vec::new();
        write_lsp_message(&mut buf, &msg).unwrap();
        let mut cursor = std::io::Cursor::new(buf);
        let decoded = read_lsp_message(&mut cursor).unwrap();
        assert_eq!(decoded["id"], 1);
        assert_eq!(decoded["method"], "initialize");
    }

    #[test]
    fn lsp_server_selection_maps_rust_ts_python_extensions() {
        assert_eq!(lsp_server_for_path(Path::new("src/main.rs")).unwrap().0, "rust-analyzer");
        assert_eq!(
            lsp_server_for_path(Path::new("src/App.tsx")).unwrap().0,
            "typescript-language-server"
        );
        assert_eq!(
            lsp_server_for_path(Path::new("script.py")).unwrap().0,
            "pyright-langserver"
        );
        assert!(lsp_server_for_path(Path::new("notes.md")).is_none());
    }

    #[test]
    fn lsp_mock_stdio_round_trip_and_idle_shutdown() {
        set_lsp_idle_ttl_for_test(Some(Duration::from_secs(1)));
        const MOCK_SERVER_JS: &str = r#"
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
}
function sendResult(id, result) {
  send({ jsonrpc: '2.0', id: id, result: result });
}
function sendNotification(method, params) {
  send({ jsonrpc: '2.0', method: method, params: params });
}
let docs = {};
function handle(msg) {
  const method = msg.method;
  if (method === 'initialize') {
    sendResult(msg.id, { capabilities: { textDocumentSync: 1 } });
    return;
  }
  if (method === 'initialized') {
    return;
  }
  if (method === 'textDocument/didOpen') {
    const td = msg.params && msg.params.textDocument;
    if (td) {
      docs[td.uri] = { text: td.text, version: td.version };
      sendNotification('textDocument/publishDiagnostics', {
        uri: td.uri,
        diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 1,
          source: 'mock',
          message: 'mock diagnostic v' + td.version
        }]
      });
    }
    return;
  }
  if (method === 'textDocument/didChange') {
    const td = msg.params && msg.params.textDocument;
    if (td) {
      const change = msg.params.contentChanges && msg.params.contentChanges[0];
      docs[td.uri] = { text: change ? change.text : '', version: td.version };
      sendNotification('textDocument/publishDiagnostics', {
        uri: td.uri,
        diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 1,
          source: 'mock',
          message: 'mock diagnostic v' + td.version
        }]
      });
    }
    return;
  }
  if (method === 'textDocument/documentSymbol') {
    sendResult(msg.id, [{
      name: 'mockSymbol',
      kind: 12,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
    }]);
    return;
  }
  if (method === 'textDocument/definition') {
    sendResult(msg.id, []);
    return;
  }
  if (method === 'textDocument/hover') {
    sendResult(msg.id, { contents: 'mock hover' });
    return;
  }
  if (method === 'textDocument/references') {
    sendResult(msg.id, []);
    return;
  }
  if (msg.id !== undefined) {
    sendResult(msg.id, null);
  }
}
function drain() {
  while (true) {
    const idx = buf.indexOf('\r\n\r\n');
    if (idx === -1) return;
    const header = buf.slice(0, idx).toString('utf8');
    const m = /content-length:\s*(\d+)/i.exec(header);
    if (!m) { buf = buf.slice(idx + 4); continue; }
    const len = parseInt(m[1], 10);
    if (buf.length < idx + 4 + len) return;
    const body = buf.slice(idx + 4, idx + 4 + len).toString('utf8');
    buf = buf.slice(idx + 4 + len);
    try { handle(JSON.parse(body)); } catch (e) { /* ignore */ }
  }
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  drain();
});
process.stdin.on('end', () => process.exit(0));
"#;
        let repo = std::env::temp_dir().join(format!(
            "kova-lsp-mock-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        fs::create_dir_all(repo.join("src")).unwrap();
        let mock_path = repo.join("mock_lsp_server.js");
        fs::write(&mock_path, MOCK_SERVER_JS).unwrap();
        let file = repo.join("src").join("main.rs");
        fs::write(&file, "fn foo() {}\n").unwrap();

        let config = serde_json::json!({
            "lsp": {
                "servers": {
                    "rust": {
                        "command": "node",
                        "args": [mock_path.to_string_lossy().to_string()],
                    },
                },
            },
        });
        fs::create_dir_all(repo.join(".kova")).unwrap();
        fs::write(repo.join(".kova").join("config.json"), serde_json::to_string(&config).unwrap()).unwrap();

        // initialize + didOpen -> diagnostics recorded by the initialize request loop
        let res = lsp_query_inner(&repo, &file, 0, 0, "definition").unwrap();
        assert_eq!(res["ok"].as_bool(), Some(true));
        assert_eq!(res["server"].as_str(), Some("node"));

        let diags = lsp_query_inner(&repo, &file, 0, 0, "diagnostics").unwrap();
        let d = diags["result"]["diagnostics"].as_array().unwrap();
        assert!(!d.is_empty());
        let first_msg = d[0]["message"].as_str().unwrap().to_string();
        assert!(first_msg.starts_with("mock diagnostic v"));

        // didChange -> updated diagnostics (version bumps on every sync)
        fs::write(&file, "fn bar() {}\n").unwrap();
        let res2 = lsp_query_inner(&repo, &file, 0, 0, "definition").unwrap();
        assert_eq!(res2["ok"].as_bool(), Some(true));

        let diags2 = lsp_query_inner(&repo, &file, 0, 0, "diagnostics").unwrap();
        let d2 = diags2["result"]["diagnostics"].as_array().unwrap();
        assert_eq!(d2.len(), 1);
        let second_msg = d2[0]["message"].as_str().unwrap().to_string();
        assert!(second_msg.starts_with("mock diagnostic v"));
        assert_ne!(second_msg, first_msg);

        // document_symbols -> structured symbol result
        let sym = lsp_query_inner(&repo, &file, 0, 0, "document_symbols").unwrap();
        assert_eq!(sym["ok"].as_bool(), Some(true));
        let syms = sym["result"].as_array().unwrap();
        assert_eq!(syms.len(), 1);
        assert_eq!(syms[0]["name"], "mockSymbol");
        assert_eq!(syms[0]["kind"], 12);

        // idle eviction after TTL expires
        std::thread::sleep(Duration::from_secs(2));
        lsp_evict_idle_sessions();
        assert_eq!(lsp_session_count(), 0);

        set_lsp_idle_ttl_for_test(None);
    }
}

// ---------------------------------------------------------------------------
// Persistent JSON-RPC 2.0 LSP client manager (Issue #440)
// ---------------------------------------------------------------------------

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Idle time after which an unused language server child process is evicted.
const LSP_IDLE_TTL: Duration = Duration::from_secs(15 * 60);

static LSP_IDLE_TTL_OVERRIDE: OnceLock<Mutex<Option<Duration>>> = OnceLock::new();

fn lsp_idle_ttl() -> Duration {
    LSP_IDLE_TTL_OVERRIDE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| *g)
        .unwrap_or(LSP_IDLE_TTL)
}

#[cfg(test)]
fn set_lsp_idle_ttl_for_test(ttl: Option<Duration>) {
    *LSP_IDLE_TTL_OVERRIDE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap() = ttl;
}

#[cfg(test)]
fn lsp_session_count() -> usize {
    lsp_sessions().lock().map(|m| m.len()).unwrap_or(0)
}


pub(crate) fn lsp_server_for_path(path: &Path) -> Option<(&'static str, &'static [&'static str], &'static str)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "rs" => Some(("rust-analyzer", &[], "rust")),
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => {
            Some(("typescript-language-server", &["--stdio"], "typescript"))
        }
        "py" => Some(("pyright-langserver", &["--stdio"], "python")),
        _ => None,
    }
}

pub(crate) fn write_lsp_message<W: Write>(writer: &mut W, msg: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(msg).map_err(|e| format!("LSP serialize failed: {e}"))?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    writer
        .write_all(header.as_bytes())
        .and_then(|_| writer.write_all(&body))
        .and_then(|_| writer.flush())
        .map_err(|e| format!("LSP write failed: {e}"))
}

pub(crate) fn read_lsp_message<R: BufRead>(reader: &mut R) -> Result<Value, String> {
    let mut content_length: Option<usize> = None;
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("LSP header read failed: {e}"))?;
        if n == 0 {
            return Err("LSP stream closed".into());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok();
            }
        }
    }
    let len = content_length.ok_or_else(|| "LSP message missing Content-Length".to_string())?;
    if len > 16 * 1024 * 1024 {
        return Err("LSP message exceeded 16 MiB cap".into());
    }
    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .map_err(|e| format!("LSP body read failed: {e}"))?;
    serde_json::from_slice(&body).map_err(|e| format!("LSP JSON decode failed: {e}"))
}

struct LspClientSession {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    last_used: Instant,
    next_id: u64,
    opened_versions: HashMap<String, i32>,
    diagnostics: HashMap<String, Vec<Value>>,
}

impl LspClientSession {
    fn spawn(repo_root: &Path, bin: &str, args: &[String]) -> Result<Self, String> {
        let mut cmd = Command::new(bin);
        cmd.args(args)
            .current_dir(repo_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = crate::util::no_window(cmd)
            .spawn()
            .map_err(|e| format!("Failed spawning LSP server '{bin}': {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("LSP server '{bin}' missing stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("LSP server '{bin}' missing stdout"))?;
        let mut sess = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            last_used: Instant::now(),
            next_id: 1,
            opened_versions: HashMap::new(),
            diagnostics: HashMap::new(),
        };
        let root_uri = path_to_file_uri(repo_root);
        let _ = sess.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": root_uri,
                "capabilities": {}
            }),
        )?;
        sess.notify("initialized", json!({}))?;
        Ok(sess)
    }

    fn touch(&mut self) {
        self.last_used = Instant::now();
    }

    fn is_idle(&self, now: Instant, ttl: Duration) -> bool {
        now.saturating_duration_since(self.last_used) >= ttl
    }

    fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        self.touch();
        write_lsp_message(
            &mut self.stdin,
            &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
        )
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.touch();
        let id = self.next_id;
        self.next_id += 1;
        write_lsp_message(
            &mut self.stdin,
            &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;
        for _ in 0..200 {
            let msg = read_lsp_message(&mut self.stdout)?;
            if msg.get("method").and_then(Value::as_str) == Some("textDocument/publishDiagnostics") {
                if let Some(p) = msg.get("params") {
                    if let (Some(uri), Some(diags)) = (
                        p.get("uri").and_then(Value::as_str),
                        p.get("diagnostics").and_then(Value::as_array),
                    ) {
                        self.diagnostics.insert(uri.to_string(), diags.clone());
                    }
                }
                continue;
            }
            if msg.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = msg.get("error") {
                    return Err(format!("LSP error: {err}"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        Err(format!("LSP request '{method}' timed out waiting for response"))
    }

    fn sync_file(&mut self, abs_path: &Path, lang_id: &str) -> Result<String, String> {
        let uri = path_to_file_uri(abs_path);
        let text = fs::read_to_string(abs_path)
            .map_err(|e| format!("Failed reading '{}': {e}", abs_path.display()))?;
        if let Some(ver) = self.opened_versions.get_mut(&uri) {
            *ver += 1;
            let v = *ver;
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": v },
                    "contentChanges": [{ "text": text }]
                }),
            )?;
        } else {
            self.opened_versions.insert(uri.clone(), 1);
            self.notify(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": lang_id,
                        "version": 1,
                        "text": text
                    }
                }),
            )?;
        }
        Ok(uri)
    }

    fn shutdown(&mut self) {
        let _ = self.notify("exit", json!(null));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn path_to_file_uri(path: &Path) -> String {
    let norm = path.to_string_lossy().replace('\\', "/");
    if norm.starts_with('/') {
        format!("file://{norm}")
    } else {
        format!("file:///{norm}")
    }
}

type LspSessionKey = (PathBuf, String, Vec<String>);

fn lsp_sessions() -> &'static Mutex<HashMap<LspSessionKey, LspClientSession>> {
    static MAP: OnceLock<Mutex<HashMap<LspSessionKey, LspClientSession>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn lsp_shutdown_all() {
    if let Ok(mut map) = lsp_sessions().lock() {
        for (_, mut sess) in map.drain() {
            sess.shutdown();
        }
    }
}

/// Evicts and cleanly shuts down all language server sessions that have been
/// idle longer than the configured TTL (default 15 minutes).
pub fn lsp_evict_idle_sessions() {
    let ttl = lsp_idle_ttl();
    let Ok(mut map) = lsp_sessions().lock() else {
        return;
    };
    let now = Instant::now();
    let idle_keys: Vec<LspSessionKey> = map
        .iter()
        .filter(|(_, sess)| sess.is_idle(now, ttl))
        .map(|(k, _)| k.clone())
        .collect();
    for key in idle_keys {
        if let Some(mut sess) = map.remove(&key) {
            sess.shutdown();
        }
    }
}

pub fn lsp_query_inner(
    repo_root: &Path,
    file_path: &Path,
    line: u32,
    character: u32,
    action: &str,
) -> Result<Value, String> {
    lsp_evict_idle_sessions();
    let base = lsp_server_for_path(file_path)
        .ok_or_else(|| format!("No LSP server configured for '{}'", file_path.display()))?;
    let project = crate::project_config::load_project_config_for_repo(Some(repo_root), None, None);
    if project.lsp_disabled() {
        return Err("LSP integration is disabled in project config".to_string());
    }
    let lang_id = base.2;
    let (bin, args) = match project.lsp_server_for_lang(lang_id) {
        Some((cmd, argv)) => (cmd, argv),
        None => (base.0.to_string(), base.1.iter().map(|s| s.to_string()).collect()),
    };
    let key = (repo_root.to_path_buf(), bin.clone(), args.clone());
    let mut map = lsp_sessions()
        .lock()
        .map_err(|_| "LSP session lock poisoned".to_string())?;
    if !map.contains_key(&key) {
        let mut sess = LspClientSession::spawn(repo_root, &bin, &args)?;
        sess.touch();
        map.insert(key.clone(), sess);
    }
    let sess = map
        .get_mut(&key)
        .ok_or_else(|| "LSP session unavailable".to_string())?;
    sess.touch();
    let uri = sess.sync_file(file_path, lang_id)?;
    let res = match action.trim().to_ascii_lowercase().as_str() {
        "definition" => sess.request(
            "textDocument/definition",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character }
            }),
        )?,
        "hover" => sess.request(
            "textDocument/hover",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character }
            }),
        )?,
        "references" => sess.request(
            "textDocument/references",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
                "context": { "includeDeclaration": true }
            }),
        )?,
        "document_symbols" => sess.request(
            "textDocument/documentSymbol",
            json!({
                "textDocument": { "uri": uri }
            }),
        )?,
        "diagnostics" => {
            let diags = sess.diagnostics.get(&uri).cloned().unwrap_or_default();
            json!({ "uri": uri, "diagnostics": diags })
        }
        other => {
            return Err(format!(
                "Unsupported LSP action '{other}' (expected definition, hover, references, diagnostics, or document_symbols)"
            ))
        }
    };
    Ok(json!({
        "ok": true,
        "server": bin,
        "action": action,
        "result": res,
    }))
}

/// Fast-path post-edit diagnostics using an already-warm persistent LSP session.
/// Returns `None` immediately when no LSP server is warm (never cold-spawns on edit).
pub fn lsp_warm_post_edit_diagnostics(
    repo_root: &Path,
    file_path: &Path,
) -> Option<Vec<LspDiagnostic>> {
    lsp_evict_idle_sessions();
    let base = lsp_server_for_path(file_path)?;
    let project = crate::project_config::load_project_config_for_repo(Some(repo_root), None, None);
    if project.lsp_disabled() {
        return None;
    }
    let lang_id = base.2;
    let (bin, args) = project
        .lsp_server_for_lang(lang_id)
        .unwrap_or_else(|| {
            (
                base.0.to_string(),
                base.1.iter().map(|arg| arg.to_string()).collect(),
            )
        });
    let key = (repo_root.to_path_buf(), bin.clone(), args);
    let mut map = lsp_sessions().lock().ok()?;
    let sess = map.get_mut(&key)?;
    sess.touch();
    let uri = sess.sync_file(file_path, lang_id).ok()?;
    let raw = sess.diagnostics.get(&uri)?;
    let rel = file_path
        .strip_prefix(repo_root)
        .unwrap_or(file_path)
        .to_string_lossy()
        .replace('\\', "/");
    let diags: Vec<LspDiagnostic> = raw
        .iter()
        .filter_map(|d| {
            let sev = match d.get("severity").and_then(Value::as_u64) {
                Some(1) => "error",
                Some(2) => "warning",
                _ => return None,
            };
            let pos = d.get("range").and_then(|r| r.get("start"));
            let line = pos.and_then(|p| p.get("line")).and_then(Value::as_u64).unwrap_or(0) as usize + 1;
            let column = pos.and_then(|p| p.get("character")).and_then(Value::as_u64).unwrap_or(0) as usize + 1;
            let message = d
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(240)
                .collect();
            Some(LspDiagnostic {
                file: rel.clone(),
                line,
                column,
                severity: sev.to_string(),
                message,
                source: bin.to_string(),
            })
        })
        .take(MAX_DIAGNOSTICS)
        .collect();
    Some(diags)
}

#[tauri::command]
pub async fn harness_lsp_query(
    repo_cwd: String,
    file_path: String,
    line: u32,
    character: u32,
    action: String,
) -> Result<Value, String> {
    crate::util::run_blocking(move || {
        let trusted = crate::harness::read_trusted_repos()?;
        let root = crate::harness::resolve_trusted_repo_with_list(Some(repo_cwd), &trusted)?;
        let target = crate::agent_engine::resolve_contained_path(&root, &file_path, false)?;
        if !target.is_file() {
            return Err("Choose a regular source file.".into());
        }
        lsp_query_inner(&root, &target, line, character, &action)
    }).await
}
