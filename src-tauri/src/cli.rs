//! Headless non-interactive CLI mode (`kova run "<prompt>"`, Issue #442).
//!
//! This module deliberately avoids all Tauri/WebKit initialization: it drives
//! the same Rust engine loop/store as the desktop app, streams NDJSON events
//! with `--json`, and returns deterministic process exit codes.

use crate::agent_engine::{
    approve_engine_run_inner, cancel_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, AgentEngineState, ApprovalDecision, EngineRunSnapshot,
    EngineRunStatus, PermissionMode,
};
use crate::agent_store::AgentStoreState;
use serde_json::{json, Value};
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Duration;

const MAX_STDIN_BYTES: usize = 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(50);

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME_ERROR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_CANCELLED: i32 = 130;

pub const USAGE: &str = r#"KOVA headless CLI

USAGE:
    kova run [OPTIONS] [PROMPT...]
    echo "prompt or context" | kova run [OPTIONS]

OPTIONS:
    --cwd <DIR>                 Working directory / repository root (default: current directory)
    --model <MODEL>             Model id (default: provider default model)
    --provider <PROVIDER>       Provider id (default: openai-api)
    --permission-mode <MODE>    plan | ask | manual | accept_edits | bypass
                               (default: saved workspace setting)
    --json                      Emit one JSON event per line (NDJSON)
    -h, --help                  Print this help

If PROMPT is omitted, piped stdin is used as the prompt. If PROMPT is supplied
and stdin is piped, stdin is appended as context. In non-interactive runs,
approval prompts are denied automatically and input questions are cancelled.

EXAMPLES:
    kova run "summarize this repository"
    git diff | kova run "review this patch"
    echo "fix the failing test" | kova run --cwd . --model gpt-5 --json
"#;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliOptions {
    pub prompt: Option<String>,
    pub cwd: Option<PathBuf>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub permission_mode: Option<PermissionMode>,
    pub json: bool,
}

impl Default for CliOptions {
    fn default() -> Self {
        Self {
            prompt: None,
            cwd: None,
            model: None,
            provider: None,
            permission_mode: None,
            json: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CliError {
    Usage(String),
}

impl CliError {
    pub fn message(&self) -> &str {
        match self {
            CliError::Usage(m) => m,
        }
    }
}

pub fn parse_permission_mode(raw: &str) -> Result<PermissionMode, CliError> {
    match raw.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "plan" => Ok(PermissionMode::Plan),
        "manual" => Ok(PermissionMode::Manual),
        "ask" => Ok(PermissionMode::Ask),
        "accept_edits" | "acceptedits" => Ok(PermissionMode::AcceptEdits),
        "bypass" => Ok(PermissionMode::Bypass),
        other => Err(CliError::Usage(format!(
            "invalid --permission-mode '{other}' (expected plan, ask, manual, accept_edits, or bypass)"
        ))),
    }
}

fn take_option_value(
    args: &[String],
    index: &mut usize,
    flag: &str,
    inline: Option<&str>,
) -> Result<String, CliError> {
    if let Some(v) = inline {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            return Err(CliError::Usage(format!("{flag} requires a non-empty value")));
        }
        return Ok(trimmed.to_string());
    }
    *index += 1;
    let Some(value) = args.get(*index) else {
        return Err(CliError::Usage(format!("{flag} requires a value")));
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(CliError::Usage(format!("{flag} requires a non-empty value")));
    }
    Ok(trimmed.to_string())
}

/// Parses arguments after the leading `run` token.
pub fn parse_run_args(args: &[String]) -> Result<CliOptions, CliError> {
    let mut opts = CliOptions::default();
    let mut positional: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut after_double_dash = false;
    while i < args.len() {
        let token = &args[i];
        if after_double_dash {
            positional.push(token.clone());
            i += 1;
            continue;
        }
        if token == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }
        if token == "--json" {
            opts.json = true;
            i += 1;
            continue;
        }
        if token == "-h" || token == "--help" {
            return Err(CliError::Usage(USAGE.to_string()));
        }
        if let Some((flag, inline)) = token.split_once('=') {
            match flag {
                "--cwd" => {
                    let v = take_option_value(args, &mut i, flag, Some(inline))?;
                    opts.cwd = Some(PathBuf::from(v));
                    i += 1;
                    continue;
                }
                "--model" => {
                    opts.model = Some(take_option_value(args, &mut i, flag, Some(inline))?);
                    i += 1;
                    continue;
                }
                "--provider" => {
                    opts.provider = Some(take_option_value(args, &mut i, flag, Some(inline))?);
                    i += 1;
                    continue;
                }
                "--permission-mode" => {
                    let raw = take_option_value(args, &mut i, flag, Some(inline))?;
                    opts.permission_mode = Some(parse_permission_mode(&raw)?);
                    i += 1;
                    continue;
                }
                _ => {}
            }
        }
        match token.as_str() {
            "--cwd" => {
                let v = take_option_value(args, &mut i, "--cwd", None)?;
                opts.cwd = Some(PathBuf::from(v));
            }
            "--model" => {
                opts.model = Some(take_option_value(args, &mut i, "--model", None)?);
            }
            "--provider" => {
                opts.provider = Some(take_option_value(args, &mut i, "--provider", None)?);
            }
            "--permission-mode" => {
                let raw = take_option_value(args, &mut i, "--permission-mode", None)?;
                opts.permission_mode = Some(parse_permission_mode(&raw)?);
            }
            other if other.starts_with('-') => {
                return Err(CliError::Usage(format!(
                    "unknown option '{other}'. Run 'kova run --help' for usage."
                )));
            }
            other => positional.push(other.to_string()),
        }
        i += 1;
    }
    if !positional.is_empty() {
        opts.prompt = Some(positional.join(" "));
    }
    Ok(opts)
}

/// Combines positional prompt and piped stdin. Piped stdin becomes the prompt
/// when none was given, or additional context when a prompt was supplied.
pub fn compose_prompt(
    positional: Option<String>,
    stdin_text: &str,
    stdin_is_terminal: bool,
) -> Result<String, CliError> {
    let prompt = positional
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let piped = if stdin_is_terminal {
        String::new()
    } else {
        stdin_text.trim().to_string()
    };
    match (prompt, piped.is_empty()) {
        (Some(p), true) => Ok(p),
        (Some(p), false) => Ok(format!("{p}\n\nPiped stdin context:\n{piped}")),
        (None, false) => Ok(piped),
        (None, true) => Err(CliError::Usage(
            "no prompt provided. Pass a prompt argument or pipe text on stdin.".to_string(),
        )),
    }
}

fn read_stdin_capped() -> Result<(bool, String), CliError> {
    let stdin = std::io::stdin();
    if stdin.is_terminal() {
        return Ok((true, String::new()));
    }
    let mut buf = Vec::new();
    stdin
        .lock()
        .take((MAX_STDIN_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| CliError::Usage(format!("failed reading stdin: {e}")))?;
    if buf.len() > MAX_STDIN_BYTES {
        return Err(CliError::Usage(format!(
            "piped stdin exceeds the {} byte limit",
            MAX_STDIN_BYTES
        )));
    }
    let text = String::from_utf8_lossy(&buf).replace('\0', "");
    Ok((false, text))
}

pub fn encode_ndjson_event(kind: &str, payload: Value) -> String {
    let mut obj = match payload {
        Value::Object(map) => map,
        other => {
            let mut map = serde_json::Map::new();
            map.insert("payload".to_string(), other);
            map
        }
    };
    obj.insert("type".to_string(), Value::String(kind.to_string()));
    Value::Object(obj).to_string()
}

fn emit_ndjson(kind: &str, payload: Value) {
    println!("{}", encode_ndjson_event(kind, payload));
    let _ = std::io::stdout().flush();
}

fn snapshot_json(snap: &EngineRunSnapshot) -> Value {
    serde_json::to_value(snap).unwrap_or_else(|_| json!({}))
}

pub fn exit_code_for_status(status: &EngineRunStatus) -> i32 {
    match status {
        EngineRunStatus::Completed | EngineRunStatus::Limited => EXIT_OK,
        EngineRunStatus::Cancelled => EXIT_CANCELLED,
        EngineRunStatus::Failed
        | EngineRunStatus::Incomplete
        | EngineRunStatus::AwaitingApproval
        | EngineRunStatus::Running => EXIT_RUNTIME_ERROR,
    }
}

fn finish_success(snap: &EngineRunSnapshot, json_mode: bool) -> i32 {
    let code = exit_code_for_status(&snap.status);
    if json_mode {
        emit_ndjson(
            "result",
            json!({
                "runId": snap.run_id,
                "sessionId": snap.session_id,
                "status": snap.status,
                "text": snap.text,
                "usage": snap.usage,
                "error": snap.error,
                "exitCode": code,
            }),
        );
    } else {
        if !snap.text.is_empty() {
            print!("{}", snap.text);
            if !snap.text.ends_with('\n') {
                println!();
            }
        }
        if let Some(err) = snap.error.as_deref().filter(|e| !e.trim().is_empty()) {
            eprintln!("error: {err}");
        }
    }
    code
}

fn emit_runtime_error(message: &str, json_mode: bool) -> i32 {
    if json_mode {
        emit_ndjson("error", json!({ "message": message }));
    } else {
        eprintln!("error: {message}");
    }
    EXIT_RUNTIME_ERROR
}

fn execute_run(opts: CliOptions) -> i32 {
    let (stdin_is_terminal, stdin_text) = match read_stdin_capped() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("error: {}", e.message());
            return EXIT_USAGE;
        }
    };
    let prompt = match compose_prompt(opts.prompt.clone(), &stdin_text, stdin_is_terminal) {
        Ok(p) => p,
        Err(e) => {
            if opts.json {
                emit_ndjson("error", json!({ "message": e.message(), "exitCode": EXIT_USAGE }));
            }
            eprintln!("error: {}", e.message());
            eprintln!("\n{USAGE}");
            return EXIT_USAGE;
        }
    };

    let cwd_raw = match opts.cwd.clone() {
        Some(p) => p,
        None => match std::env::current_dir() {
            Ok(p) => p,
            Err(e) => return emit_runtime_error(&format!("failed resolving current directory: {e}"), opts.json),
        },
    };
    let cwd = match crate::harness::trust_repo_for_cli(&cwd_raw) {
        Ok(p) => p,
        Err(e) => return emit_runtime_error(&e, opts.json),
    };

    let settings = crate::config::get_settings_for_repo(Some(std::path::Path::new(&cwd))).ok();
    let provider = opts
        .provider
        .clone()
        .unwrap_or_else(|| "openai-api".to_string());
    let model = opts.model.clone().unwrap_or_else(|| {
        crate::providers::lookup_provider_config(&provider)
            .and_then(|p| p.model_hint)
            .unwrap_or_else(|| "gpt-5".to_string())
    });
    let permission_mode = opts.permission_mode.unwrap_or_else(|| {
        let saved = settings
            .as_ref()
            .map(|s| s.default_permission_mode.as_str())
            .unwrap_or("ask");
        parse_permission_mode(saved).unwrap_or(PermissionMode::Ask)
    });

    let store = match AgentStoreState::init() {
        Ok(s) => s,
        Err(e) => return emit_runtime_error(&e, opts.json),
    };
    let engine = AgentEngineState::default();
    let handle = match start_engine_run_inner(
        &engine,
        &store,
        None,
        "cli".to_string(),
        provider.clone(),
        model.clone(),
        cwd.clone(),
        prompt,
        None,
        None,
        None,
        Some(permission_mode),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    ) {
        Ok(h) => h,
        Err(e) => return emit_runtime_error(&e, opts.json),
    };

    if opts.json {
        emit_ndjson(
            "run_started",
            json!({
                "runId": handle.run_id,
                "sessionId": handle.session_id,
                "provider": provider,
                "model": model,
                "cwd": cwd,
                "permissionMode": permission_mode,
            }),
        );
    }

    let mut last_snapshot: Option<EngineRunSnapshot> = None;
    let mut denied_call: Option<String> = None;
    let mut cancelled_question: Option<String> = None;
    let terminal_snapshot: EngineRunSnapshot;
    loop {
        let snap = match poll_engine_run_inner(&engine, &handle.run_id) {
            Ok(s) => s,
            Err(e) => return emit_runtime_error(&e, opts.json),
        };
        let changed = last_snapshot
            .as_ref()
            .map(|prev| prev != &snap)
            .unwrap_or(true);
        if changed && opts.json && !snap.done {
            emit_ndjson("run_update", snapshot_json(&snap));
        }
        if snap.done {
            terminal_snapshot = snap;
            break;
        }
        // Headless mode cannot interactively answer approval/question gates.
        if let Some(pending) = snap.pending_approval.as_ref() {
            if denied_call.as_deref() != Some(pending.call_id.as_str()) {
                let _ = approve_engine_run_inner(
                    &engine,
                    &handle.run_id,
                    &pending.call_id,
                    ApprovalDecision::Deny,
                );
                if opts.json {
                    emit_ndjson(
                        "approval_denied",
                        json!({
                            "runId": handle.run_id,
                            "callId": pending.call_id,
                            "tool": pending.tool_name,
                        }),
                    );
                } else {
                    eprintln!(
                        "[cli] denied approval for {} in non-interactive mode",
                        pending.tool_name
                    );
                }
                denied_call = Some(pending.call_id.clone());
            }
        }
        if let Some(question) = snap.pending_question.as_ref() {
            if cancelled_question.as_deref() != Some(question.call_id.as_str()) {
                let _ = cancel_engine_run_inner(&engine, &handle.run_id);
                if opts.json {
                    emit_ndjson(
                        "question_cancelled",
                        json!({
                            "runId": handle.run_id,
                            "callId": question.call_id,
                            "message": "input question cannot be answered in non-interactive mode",
                        }),
                    );
                }
                cancelled_question = Some(question.call_id.clone());
            }
        }
        last_snapshot = Some(snap);
        std::thread::sleep(POLL_INTERVAL);
    }

    finish_success(&terminal_snapshot, opts.json)
}

/// Runs the CLI when argv starts with `run`; returns `None` for normal desktop
/// startup so the caller can launch the GUI as usual.
pub fn run_if_requested() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("run") {
        return None;
    }
    Some(run_from_args(&args[2..]))
}

fn run_from_args(args: &[String]) -> i32 {
    let opts = match parse_run_args(args) {
        Ok(o) => o,
        Err(e) => {
            if e.message() == USAGE {
                println!("{USAGE}");
                return EXIT_OK;
            }
            eprintln!("error: {}", e.message());
            eprintln!("\n{USAGE}");
            return EXIT_USAGE;
        }
    };
    execute_run(opts)
}

/// Entrypoint for the dedicated `kova` binary.
pub fn run_cli_binary() -> i32 {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("run") => run_from_args(&args[2..]),
        Some("-h") | Some("--help") | Some("help") | None => {
            print!("{USAGE}");
            EXIT_OK
        }
        Some(other) => {
            eprintln!("error: unknown command '{other}'. Expected 'run'.");
            eprintln!("\n{USAGE}");
            EXIT_USAGE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_all_required_flags_and_equal_syntax() {
        let opts = parse_run_args(&strings(&[
            "review",
            "--cwd",
            "/tmp/repo",
            "--model=gpt-5-mini",
            "--provider",
            "acme",
            "--permission-mode",
            "accept-edits",
            "--json",
            "the",
            "patch",
        ]))
        .unwrap();
        assert_eq!(opts.cwd, Some(PathBuf::from("/tmp/repo")));
        assert_eq!(opts.model.as_deref(), Some("gpt-5-mini"));
        assert_eq!(opts.provider.as_deref(), Some("acme"));
        assert_eq!(opts.permission_mode, Some(PermissionMode::AcceptEdits));
        assert!(opts.json);
        assert_eq!(opts.prompt.as_deref(), Some("review the patch"));
    }

    #[test]
    fn rejects_bad_arguments_and_missing_prompt_input() {
        assert!(parse_run_args(&strings(&["--unknown"])).is_err());
        assert!(parse_run_args(&strings(&["--cwd"])).is_err());
        assert!(parse_run_args(&strings(&["--permission-mode", "yolo"])).is_err());
        let err = compose_prompt(None, "", true).unwrap_err();
        assert!(err.message().contains("no prompt"));
        // A literal prompt beginning with dashes works after `--`.
        let opts = parse_run_args(&strings(&["--", "--not-a-flag"])).unwrap();
        assert_eq!(opts.prompt.as_deref(), Some("--not-a-flag"));
    }

    #[test]
    fn composes_prompt_from_stdin_and_appends_piped_context() {
        assert_eq!(
            compose_prompt(None, "fix failing tests\n", false).unwrap(),
            "fix failing tests"
        );
        assert_eq!(
            compose_prompt(Some("Review this diff".into()), "diff --git a/x b/x", false).unwrap(),
            "Review this diff\n\nPiped stdin context:\ndiff --git a/x b/x"
        );
        // Terminal stdin is ignored when a positional prompt exists.
        assert_eq!(
            compose_prompt(Some("hello".into()), "unused", true).unwrap(),
            "hello"
        );
    }

    #[test]
    fn ndjson_events_are_single_valid_json_lines_with_type() {
        let line = encode_ndjson_event(
            "run_update",
            json!({ "runId": "r1", "text": "line1\nline2" }),
        );
        assert!(!line.contains('\n'));
        let value: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(value.get("type").and_then(Value::as_str), Some("run_update"));
        assert_eq!(value.get("runId").and_then(Value::as_str), Some("r1"));

        let started = encode_ndjson_event("run_started", json!({ "runId": "r1" }));
        let result = encode_ndjson_event("result", json!({ "status": "completed", "exitCode": 0 }));
        assert_eq!(
            serde_json::from_str::<Value>(&started).unwrap()["type"],
            "run_started"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&result).unwrap()["type"],
            "result"
        );
    }

    #[test]
    fn exit_codes_map_success_failure_and_cancel() {
        assert_eq!(exit_code_for_status(&EngineRunStatus::Completed), 0);
        assert_eq!(exit_code_for_status(&EngineRunStatus::Limited), 0);
        assert_eq!(exit_code_for_status(&EngineRunStatus::Failed), 1);
        assert_eq!(exit_code_for_status(&EngineRunStatus::Incomplete), 1);
        assert_eq!(exit_code_for_status(&EngineRunStatus::Cancelled), 130);
    }
}
