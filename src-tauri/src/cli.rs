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
use crate::agent_store::{
    get_session, list_events, list_sessions, AgentStoreState, SessionSummary,
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::fs;
use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
    kova sessions list [--cwd <DIR>] [--json]
    kova sessions show <id> [--json]
    kova doctor [--cwd <DIR>] [--json]
    kova acp
    kova tui [OPTIONS]
    kova skill list [--cwd <DIR>] [--json]
    kova skill add <SOURCE> [--name <SLUG>] [--repo] [--cwd <DIR>]
    kova mcp list [--cwd <DIR>] [--json]
    kova mcp add <ID> (--command <CMD> [--arg <A>...] | --url <URL>) [--cwd <DIR>]
    kova bug-report [--cwd <DIR>] [--session <ID>] [--output <PATH>]
    kova login [openrouter|github] [--no-browser]
    kova stats [--days <N>] [--workspace <WS>] [--json]
    kova attach <ID> [--run] [--url <URL>] [--token <TOKEN>] [--after-seq <N>] [--json]
    kova daemon [--port <PORT>] [--print-token]
    kova replay <SESSION_ID> [--from-file <PATH>] [--export <PATH>] [--permission-mode <MODE>] [--compact-budget <BYTES>] [--json]
    kova sync export --workspace <WS> --output <PATH> [--passphrase <PASS>]
    kova sync import --input <PATH> [--passphrase <PASS>] [--json]

RUN OPTIONS:
    --cwd <DIR>                 Working directory / repository root (default: current directory)
    --model <MODEL>             Model id (default: provider default model)
    --provider <PROVIDER>       Provider id (default: openai-api)
    --permission-mode <MODE>    plan | ask | manual | accept_edits | bypass
                               (default: saved workspace setting)
    --session <ID>              Resume a specific SQLite session id
    --continue                  Resume the most recent session for --cwd
    --agent <NAME>              Apply a discovered or project-defined agent persona
    --effort <LEVEL>            auto | low | medium | high
    --max-turns <N>             Maximum agent turns for this run (positive integer)
    --output <PATH>             Atomically write final agent output to PATH
    --daemon <URL>              Submit run to a live loopback daemon instead of local engine
    --token <TOKEN>             Bearer token for --daemon (or set KOVA_DAEMON_TOKEN)
    --json                      Emit one JSON event per line (NDJSON)
    -h, --help                  Print this help

If PROMPT is omitted, piped stdin is used as the prompt. If PROMPT is supplied
and stdin is piped, stdin is appended as context. In non-interactive runs,
approval prompts are denied automatically and input questions are cancelled.

EXAMPLES:
    kova run "summarize this repository"
    git diff | kova run "review this patch"
    echo "fix the failing test" | kova run --cwd . --model gpt-5 --json
    kova run --continue --cwd . "and now add tests"
    kova run --agent reviewer --effort high --output /tmp/review.md "review this diff"
    kova sessions list --cwd . --json
    kova sessions show <id>
    kova doctor --json
"#;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CliOptions {
    pub prompt: Option<String>,
    pub cwd: Option<PathBuf>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub permission_mode: Option<PermissionMode>,
    pub json: bool,
    pub session: Option<String>,
    pub continue_latest: bool,
    pub agent: Option<String>,
    pub effort: Option<String>,
    pub max_turns: Option<usize>,
    pub output: Option<PathBuf>,
    pub daemon: Option<String>,
    pub token: Option<String>,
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

pub fn parse_effort(raw: &str) -> Result<String, CliError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Ok("auto".into()),
        "low" | "medium" | "high" => Ok(raw.trim().to_ascii_lowercase()),
        other => Err(CliError::Usage(format!(
            "invalid --effort '{other}' (expected auto, low, medium, or high)"
        ))),
    }
}

pub fn parse_max_turns(raw: &str) -> Result<usize, CliError> {
    match raw.trim().parse::<usize>() {
        Ok(n) if (1..=10_000).contains(&n) => Ok(n),
        _ => Err(CliError::Usage(format!(
            "invalid --max-turns '{}' (expected a positive integer)",
            raw.trim()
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
        if token == "--continue" {
            opts.continue_latest = true;
            i += 1;
            continue;
        }
        if token == "-h" || token == "--help" {
            return Err(CliError::Usage(USAGE.to_string()));
        }
        let (flag, inline) = match token.split_once('=') {
            Some((f, v)) => (Some(f), Some(v)),
            None => (None, None),
        };
        let option_name = flag.unwrap_or(token.as_str());
        match option_name {
            "--cwd" => {
                let v = take_option_value(args, &mut i, "--cwd", inline)?;
                opts.cwd = Some(PathBuf::from(v));
            }
            "--model" => {
                opts.model = Some(take_option_value(args, &mut i, "--model", inline)?);
            }
            "--provider" => {
                opts.provider = Some(take_option_value(args, &mut i, "--provider", inline)?);
            }
            "--permission-mode" => {
                let raw = take_option_value(args, &mut i, "--permission-mode", inline)?;
                opts.permission_mode = Some(parse_permission_mode(&raw)?);
            }
            "--session" => {
                opts.session = Some(take_option_value(args, &mut i, "--session", inline)?);
            }
            "--agent" => {
                opts.agent = Some(take_option_value(args, &mut i, "--agent", inline)?);
            }
            "--effort" => {
                let raw = take_option_value(args, &mut i, "--effort", inline)?;
                opts.effort = Some(parse_effort(&raw)?);
            }
            "--max-turns" => {
                let raw = take_option_value(args, &mut i, "--max-turns", inline)?;
                opts.max_turns = Some(parse_max_turns(&raw)?);
            }
            "--output" => {
                let v = take_option_value(args, &mut i, "--output", inline)?;
                opts.output = Some(PathBuf::from(v));
            }
            "--daemon" => {
                let v = take_option_value(args, &mut i, "--daemon", inline)?;
                opts.daemon = Some(validate_loopback_attach_url(&v)?);
            }
            "--token" => {
                let v = take_option_value(args, &mut i, "--token", inline)?;
                opts.token = Some(v);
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
    if opts.session.is_some() && opts.continue_latest {
        return Err(CliError::Usage(
            "--session and --continue are mutually exclusive".into(),
        ));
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

/// Resolves `--session` (must exist) or `--continue` (latest CLI session for
/// this repository cwd) against the shared SQLite agent store (Issue #455).
pub fn resolve_run_session(
    store: &AgentStoreState,
    session: Option<&str>,
    continue_latest: bool,
    cwd: &Path,
) -> Result<Option<String>, String> {
    if let Some(id) = session.map(str::trim).filter(|s| !s.is_empty()) {
        let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
        get_session(&conn, id)?;
        return Ok(Some(id.to_string()));
    }
    if !continue_latest {
        return Ok(None);
    }
    let raw_cwd = cwd.to_string_lossy().to_string();
    let canon_cwd = fs::canonicalize(cwd)
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    let found: Option<String> = conn
        .query_row(
            "SELECT id FROM agent_sessions
             WHERE workspace_id = 'cli'
               AND (repo_cwd = ?1 OR (?2 IS NOT NULL AND repo_cwd = ?2))
             ORDER BY updated_at_ms DESC LIMIT 1",
            params![raw_cwd, canon_cwd],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("failed resolving latest session: {e}"))?;
    match found {
        Some(id) => Ok(Some(id)),
        None => Err(format!(
            "no previous CLI session found for {} (run without --continue first)",
            cwd.display()
        )),
    }
}

/// Resolves a named persona/project agent for `--agent` (Issue #455). Full
/// runtime enforcement of persona tool/model overrides lives in the engine.
pub fn resolve_cli_agent(repo: &Path, name: &str) -> Result<(Option<String>, Option<String>), CliError> {
    let wanted = name.trim();
    let personas = crate::instruction_files::discover_agent_personas(
        Some(repo),
        dirs::home_dir().as_deref(),
    );
    if let Some(persona) = personas
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(wanted))
    {
        return Ok((Some(persona.prompt.clone()), persona.model.clone()));
    }
    let project = crate::project_config::load_effective_project_config(Some(repo));
    if let Some(agent) = project.agents.get(wanted) {
        return Ok((
            (!agent.prompt.trim().is_empty()).then(|| agent.prompt.clone()),
            agent.model.clone(),
        ));
    }
    Err(CliError::Usage(format!(
        "unknown --agent '{wanted}' (no matching persona or project agent found)"
    )))
}

/// Atomically writes the final agent output to `path` (same-directory temp file
/// + rename), creating parent directories when needed (Issue #455).
pub fn write_output_atomic(path: &Path, text: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| format!("failed creating output directory {}: {e}", parent.display()))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "output path has no file name".to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".{file_name}.tmp-{}-{nonce}", std::process::id()));
    let result = (|| -> Result<(), String> {
        fs::write(&tmp, text).map_err(|e| format!("write {} failed: {e}", tmp.display()))?;
        fs::rename(&tmp, path).map_err(|e| {
            format!(
                "rename {} -> {} failed: {e}",
                tmp.display(),
                path.display()
            )
        })?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn filter_sessions_by_cwd(sessions: Vec<SessionSummary>, cwd: Option<&Path>) -> Vec<SessionSummary> {
    let Some(cwd) = cwd else { return sessions };
    let raw = cwd.to_string_lossy().to_string();
    let canon = fs::canonicalize(cwd)
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    sessions
        .into_iter()
        .filter(|s| {
            s.repo_cwd == raw || canon.as_deref().is_some_and(|c| s.repo_cwd == c)
        })
        .collect()
}

pub fn format_sessions_list(sessions: &[SessionSummary], json_mode: bool) -> String {
    if json_mode {
        return serde_json::to_string_pretty(sessions).unwrap_or_else(|_| "[]".to_string());
    }
    if sessions.is_empty() {
        return "No sessions found.".to_string();
    }
    sessions
        .iter()
        .map(|s| {
            format!(
                "{}\t{}\t{}\t{}",
                s.id, s.updated_at_ms, s.workspace_id, s.title
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn format_session_show(
    session: &SessionSummary,
    events: &[crate::agent_store::SessionEvent],
    json_mode: bool,
) -> String {
    if json_mode {
        return serde_json::to_string_pretty(&json!({
            "session": session,
            "events": events,
        }))
        .unwrap_or_else(|_| "{}".to_string());
    }
    let mut lines = vec![
        format!("id: {}", session.id),
        format!("title: {}", session.title),
        format!("workspace: {}", session.workspace_id),
        format!("repo: {}", session.repo_cwd),
        format!("provider: {}", session.provider_id),
        format!("model: {}", session.model),
        format!("head: {}", session.head_seq),
        format!("events: {}", events.len()),
    ];
    for event in events {
        lines.push(format!("  #{} {}", event.seq, event.event_type));
    }
    lines.join("\n")
}

pub fn format_doctor_report(report: &Value, json_mode: bool) -> String {
    if json_mode {
        return serde_json::to_string_pretty(report).unwrap_or_else(|_| "{}".to_string());
    }
    let mut lines = Vec::new();
    if let Some(v) = report.get("platform").and_then(Value::as_str) {
        lines.push(format!("platform: {v}"));
    }
    if let Some(v) = report.get("activeRuns") {
        lines.push(format!("activeRuns: {v}"));
    }
    if let Some(v) = report.get("warmMcpSessions") {
        lines.push(format!("warmMcpSessions: {v}"));
    }
    if let Some(repo) = report.get("repo") {
        let exists = repo.get("exists").and_then(Value::as_bool).unwrap_or(false);
        let git = repo.get("isGitRepo").and_then(Value::as_bool).unwrap_or(false);
        let stack = repo.get("stack").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("repo: exists={exists} git={git} stack={stack}"));
    }
    if let Some(tools) = report.get("tools").and_then(Value::as_object) {
        let entries: Vec<String> = tools
            .iter()
            .map(|(name, ok)| format!("{name}={}", ok.as_bool().unwrap_or(false)))
            .collect();
        lines.push(format!("tools: {}", entries.join(" ")));
    }
    lines.join("\n")
}

#[allow(clippy::type_complexity)]
fn parse_simple_options(
    args: &[String],
    allowed: &[&str],
) -> Result<(Vec<String>, std::collections::BTreeMap<String, String>, bool), CliError> {
    let mut positional = Vec::new();
    let mut values = std::collections::BTreeMap::new();
    let mut json_mode = false;
    let mut i = 0usize;
    while i < args.len() {
        let token = &args[i];
        if token == "--json" {
            json_mode = true;
        } else if token == "-h" || token == "--help" {
            return Err(CliError::Usage(USAGE.to_string()));
        } else if let Some((flag, inline)) = token.split_once('=') {
            if !allowed.contains(&flag) {
                return Err(CliError::Usage(format!("unknown option '{flag}'")));
            }
            let v = take_option_value(args, &mut i, flag, Some(inline))?;
            values.insert(flag.to_string(), v);
        } else if allowed.contains(&token.as_str()) {
            let v = take_option_value(args, &mut i, token.as_str(), None)?;
            values.insert(token.clone(), v);
        } else if token.starts_with('-') {
            return Err(CliError::Usage(format!("unknown option '{token}'")));
        } else {
            positional.push(token.clone());
        }
        i += 1;
    }
    Ok((positional, values, json_mode))
}

fn report_cli_usage_error(err: &CliError) -> i32 {
    if err.message() == USAGE {
        println!("{USAGE}");
        EXIT_OK
    } else {
        eprintln!("error: {}", err.message());
        eprintln!("\n{USAGE}");
        EXIT_USAGE
    }
}

pub fn run_sessions_command(args: &[String]) -> i32 {
    let Some(sub) = args.first().map(String::as_str) else {
        return report_cli_usage_error(&CliError::Usage(
            "sessions requires a subcommand: list or show".into(),
        ));
    };
    if sub == "-h" || sub == "--help" {
        print!("{USAGE}");
        return EXIT_OK;
    }
    let rest = &args[1..];
    match sub {
        "list" => {
            let (positional, values, json_mode) =
                match parse_simple_options(rest, &["--cwd"]) {
                    Ok(v) => v,
                    Err(e) => return report_cli_usage_error(&e),
                };
            if !positional.is_empty() {
                return report_cli_usage_error(&CliError::Usage(
                    "sessions list does not accept positional arguments".into(),
                ));
            }
            let store = match AgentStoreState::init() {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: {e}");
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let sessions = {
                let conn = match store.0.lock() {
                    Ok(c) => c,
                    Err(_) => {
                        eprintln!("error: agent store lock poisoned");
                        return EXIT_RUNTIME_ERROR;
                    }
                };
                match list_sessions(&conn, "cli") {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("error: {e}");
                        return EXIT_RUNTIME_ERROR;
                    }
                }
            };
            let cwd_path = values.get("--cwd").map(PathBuf::from);
            let filtered = filter_sessions_by_cwd(sessions, cwd_path.as_deref());
            println!("{}", format_sessions_list(&filtered, json_mode));
            EXIT_OK
        }
        "show" => {
            let (positional, _values, json_mode) =
                match parse_simple_options(rest, &[]) {
                    Ok(v) => v,
                    Err(e) => return report_cli_usage_error(&e),
                };
            if positional.len() != 1 {
                return report_cli_usage_error(&CliError::Usage(
                    "sessions show requires exactly one <id>".into(),
                ));
            }
            let id = positional[0].clone();
            let store = match AgentStoreState::init() {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: {e}");
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let conn = match store.0.lock() {
                Ok(c) => c,
                Err(_) => {
                    eprintln!("error: agent store lock poisoned");
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let session = match get_session(&conn, &id) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: {e}");
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let events = match list_events(&conn, &id) {
                Ok(e) => e,
                Err(e) => {
                    eprintln!("error: {e}");
                    return EXIT_RUNTIME_ERROR;
                }
            };
            println!("{}", format_session_show(&session, &events, json_mode));
            EXIT_OK
        }
        other => report_cli_usage_error(&CliError::Usage(format!(
            "unknown sessions subcommand '{other}' (expected list or show)"
        ))),
    }
}

pub fn run_doctor_command(args: &[String]) -> i32 {
    let (positional, values, json_mode) = match parse_simple_options(args, &["--cwd"]) {
        Ok(v) => v,
        Err(e) => return report_cli_usage_error(&e),
    };
    if !positional.is_empty() {
        return report_cli_usage_error(&CliError::Usage(
            "doctor does not accept positional arguments".into(),
        ));
    }
    let cwd = match values.get("--cwd") {
        Some(dir) => PathBuf::from(dir),
        None => match std::env::current_dir() {
            Ok(d) => d,
            Err(e) => {
                eprintln!("error: failed resolving current directory: {e}");
                return EXIT_RUNTIME_ERROR;
            }
        },
    };
    let report = crate::agent_engine::engine_doctor_report_inner(0, Some(&cwd));
    println!("{}", format_doctor_report(&report, json_mode));
    EXIT_OK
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
    let agent = match opts.agent.as_deref() {
        Some(name) => match resolve_cli_agent(Path::new(&cwd), name) {
            Ok(a) => Some(a),
            Err(e) => {
                if opts.json {
                    emit_ndjson("error", json!({ "message": e.message(), "exitCode": EXIT_USAGE }));
                }
                eprintln!("error: {}", e.message());
                return EXIT_USAGE;
            }
        },
        None => None,
    };
    let system_prompt_override = agent.as_ref().and_then(|(prompt, _)| prompt.clone());
    let agent_model = agent.as_ref().and_then(|(_, model)| model.clone());
    let provider = opts
        .provider
        .clone()
        .unwrap_or_else(|| "openai-api".to_string());
    let model = opts.model.clone().or(agent_model).unwrap_or_else(|| {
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
    let session_id = match resolve_run_session(
        &store,
        opts.session.as_deref(),
        opts.continue_latest,
        Path::new(&cwd),
    ) {
        Ok(id) => id,
        Err(e) => {
            if opts.json {
                emit_ndjson("error", json!({ "message": e, "exitCode": EXIT_USAGE }));
            }
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    if let Some(daemon_url) = opts.daemon.clone() {
        let token = opts
            .token
            .clone()
            .or_else(|| {
                std::env::var("KOVA_DAEMON_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let Some(token) = token else {
            eprintln!("error: --daemon requires --token or KOVA_DAEMON_TOKEN");
            return EXIT_USAGE;
        };
        let client = match reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(c) => c,
            Err(e) => return emit_runtime_error(&format!("http client init failed: {e}"), opts.json),
        };
        let payload = json!({
            "workspaceId": "cli",
            "provider": provider,
            "model": model,
            "repoCwd": cwd,
            "prompt": prompt,
            "sessionId": session_id,
            "maxTurns": opts.max_turns,
            "permissionMode": permission_mode,
        });
        let resp = match client
            .post(format!("{daemon_url}/v1/runs"))
            .bearer_auth(&token)
            .header("Content-Type", "application/json")
            .body(payload.to_string())
            .send()
        {
            Ok(r) => r,
            Err(e) => return emit_runtime_error(&format!("failed to submit run to daemon: {e}"), opts.json),
        };
        if !resp.status().is_success() {
            return emit_runtime_error(
                &format!("daemon returned HTTP {}", resp.status().as_u16()),
                opts.json,
            );
        }
        let body_text = match resp.text() {
            Ok(t) => t,
            Err(e) => return emit_runtime_error(&format!("failed reading daemon response: {e}"), opts.json),
        };
        let body: Value = match serde_json::from_str(&body_text) {
            Ok(v) => v,
            Err(e) => return emit_runtime_error(&format!("invalid daemon response: {e}"), opts.json),
        };
        let Some(run_id) = body.get("runId").and_then(Value::as_str) else {
            return emit_runtime_error("daemon response missing runId", opts.json);
        };
        let stream_url = format!("{daemon_url}/v1/runs/{run_id}/stream");
        return stream_daemon_sse_endpoint(&stream_url, &token, opts.json, opts.output.as_deref());
    }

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
        session_id,
        None,
        opts.max_turns,
        Some(permission_mode),
        system_prompt_override,
        None,
        None,
        None,
        opts.effort.clone(),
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

    if let Some(output_path) = opts.output.as_ref() {
        if let Err(e) = write_output_atomic(output_path, &terminal_snapshot.text) {
            return emit_runtime_error(&e, opts.json);
        }
    }
    finish_success(&terminal_snapshot, opts.json)
}

/// Runs the CLI when argv starts with a headless subcommand; returns `None` for
/// normal desktop startup so the caller can launch the GUI as usual.
pub fn run_if_requested() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("run") => Some(run_from_args(&args[2..])),
        Some("sessions") => Some(run_sessions_command(&args[2..])),
        Some("doctor") => Some(run_doctor_command(&args[2..])),
        Some("acp") => Some(crate::acp::run_acp_stdio()),
        Some("tui") => Some(crate::tui::run_tui_command(&args[2..])),
        Some("skill") => Some(run_skill_command(&args[2..])),
        Some("mcp") => Some(run_mcp_command(&args[2..])),
        Some("bug-report") => Some(run_bug_report_command(&args[2..])),
        Some("login") => Some(run_login_command(&args[2..])),
        Some("stats") => Some(run_stats_command(&args[2..])),
        _ => None,
    }
}

pub fn run_stats_command(args: &[String]) -> i32 {
    let mut days: u64 = 30;
    let mut workspace: Option<String> = None;
    let mut as_json = false;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--days" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<u64>().ok()) {
                    days = v;
                }
            }
            "--workspace" => {
                i += 1;
                workspace = args.get(i).cloned();
            }
            "--json" => as_json = true,
            other => {
                eprintln!("error: unknown stats option '{other}'");
                return EXIT_USAGE;
            }
        }
        i += 1;
    }
    let store = match AgentStoreState::init() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_RUNTIME_ERROR;
        }
    };
    let report = match store.0.lock() {
        Ok(conn) => crate::agent_store::compute_usage_analytics(&conn, workspace.as_deref(), days),
        Err(_) => Err("store lock poisoned".into()),
    };
    match report {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()));
            } else {
                let t = &val["totals"];
                println!(
                    "KOVA Usage Analytics (last {} days)\n  Runs: {}  Turns: {}\n  Input tokens: {}  Output tokens: {}\n  Cache read: {}  Hit rate: {}%\n  Avg speed: {} tok/s\n  Est. cost: ${:.4}  Est. cache savings: ${:.4}",
                    val["windowDays"].as_u64().unwrap_or(days),
                    t["runs"].as_u64().unwrap_or(0),
                    t["turns"].as_u64().unwrap_or(0),
                    t["inputTokens"].as_u64().unwrap_or(0),
                    t["outputTokens"].as_u64().unwrap_or(0),
                    t["cacheReadTokens"].as_u64().unwrap_or(0),
                    t["cacheHitRatePct"].as_f64().unwrap_or(0.0),
                    t["avgTokensPerSec"].as_f64().unwrap_or(0.0),
                    t["estimatedCostUsd"].as_f64().unwrap_or(0.0),
                    t["estimatedCacheSavingsUsd"].as_f64().unwrap_or(0.0),
                );
                if let Some(arr) = val["byModel"].as_array() {
                    if !arr.is_empty() {
                        println!("\nBy model:");
                        for m in arr {
                            println!(
                                "  {}:{}  runs={}  cache={}%  cost=${:.4}",
                                m["provider"].as_str().unwrap_or(""),
                                m["model"].as_str().unwrap_or(""),
                                m["runs"].as_u64().unwrap_or(0),
                                m["cacheHitRatePct"].as_f64().unwrap_or(0.0),
                                m["estimatedCostUsd"].as_f64().unwrap_or(0.0),
                            );
                        }
                    }
                }
            }
            EXIT_OK
        }
        Err(e) => {
            eprintln!("error: {e}");
            EXIT_RUNTIME_ERROR
        }
    }
}

pub fn run_login_command(args: &[String]) -> i32 {
    let mut provider = "openrouter".to_string();
    let mut no_browser = false;
    for arg in args {
        match arg.as_str() {
            "--no-browser" => no_browser = true,
            "openrouter" | "github" => provider = arg.clone(),
            other => {
                eprintln!("error: unknown login argument '{other}' (expected openrouter, github, or --no-browser)");
                return EXIT_USAGE;
            }
        }
    }
    match provider.as_str() {
        "openrouter" => match crate::oauth::openrouter_oauth_login(!no_browser, 180) {
            Ok(val) => {
                println!(
                    "Connected OpenRouter (saved to Vault secret {}).",
                    val["secretName"].as_str().unwrap_or("openrouter_api_key")
                );
                EXIT_OK
            }
            Err(e) => {
                eprintln!("error: {e}");
                EXIT_RUNTIME_ERROR
            }
        },
        "github" => match crate::oauth::oauth_github_device_start_blocking(None, crate::oauth::GITHUB_BASE_URL) {
            Ok(start) => {
                let device_code = start["deviceCode"].as_str().unwrap_or("").to_string();
                let user_code = start["userCode"].as_str().unwrap_or("");
                let uri = start["verificationUri"]
                    .as_str()
                    .unwrap_or("https://github.com/login/device");
                let interval = start["interval"].as_u64().unwrap_or(5).clamp(2, 30);
                println!("Visit {uri} and enter code: {user_code}");
                for _ in 0..60 {
                    std::thread::sleep(Duration::from_secs(interval));
                    match crate::oauth::oauth_github_device_poll_blocking(None, device_code.clone(), crate::oauth::GITHUB_BASE_URL) {
                        Ok(res) => match res["state"].as_str() {
                            Some("completed") => {
                                println!(
                                    "Connected GitHub (saved to Vault secret {}).",
                                    res["secretName"].as_str().unwrap_or("GITHUB_TOKEN")
                                );
                                return EXIT_OK;
                            }
                            Some("pending") => continue,
                            _ => {
                                eprintln!(
                                    "error: GitHub authorization failed ({})",
                                    res["error"].as_str().unwrap_or("unknown")
                                );
                                return EXIT_RUNTIME_ERROR;
                            }
                        },
                        Err(e) => {
                            eprintln!("error: {e}");
                            return EXIT_RUNTIME_ERROR;
                        }
                    }
                }
                eprintln!("error: GitHub device authorization timed out");
                EXIT_RUNTIME_ERROR
            }
            Err(e) => {
                eprintln!("error: {e}");
                EXIT_RUNTIME_ERROR
            }
        },
        _ => EXIT_USAGE,
    }
}

fn sanitize_registry_slug(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    if cleaned.is_empty() || cleaned.contains("..") {
        return Err(format!("invalid name/id '{raw}' (use letters, digits, '-' or '_')"));
    }
    Ok(cleaned)
}

pub(crate) fn install_skill_from_content(
    base_dir: &Path,
    slug: &str,
    content: &str,
) -> Result<PathBuf, String> {
    let clean_slug = sanitize_registry_slug(slug)?;
    if content.trim().is_empty() {
        return Err("SKILL.md is empty".into());
    }
    if crate::extensions::looks_like_raw_secret(content) {
        return Err("refusing to install skill containing secret-like content".into());
    }
    let dir = base_dir.join("skills").join(&clean_slug);
    let target = dir.join("SKILL.md");
    crate::util::atomic_write_bytes(&target, content.as_bytes())?;
    Ok(target)
}

fn discover_skill_files_in_dirs(dirs: &[PathBuf]) -> Vec<Value> {
    let mut out = Vec::new();
    for root in dirs {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let skill_md = path.join("SKILL.md");
            if skill_md.is_file() {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string();
                out.push(json!({
                    "name": name,
                    "path": skill_md.display().to_string(),
                    "root": root.display().to_string(),
                }));
            }
        }
    }
    out
}

pub fn run_skill_command(args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    let mut cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut as_json = false;
    let mut repo_scope = false;
    let mut explicit_name: Option<String> = None;
    let mut positional = Vec::new();
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    cwd = PathBuf::from(v);
                }
            }
            "--name" => {
                i += 1;
                explicit_name = args.get(i).cloned();
            }
            "--repo" => repo_scope = true,
            "--json" => as_json = true,
            other if !other.starts_with('-') => positional.push(other.to_string()),
            other => {
                eprintln!("error: unknown skill option '{other}'");
                return EXIT_USAGE;
            }
        }
        i += 1;
    }
    match sub {
        "list" => {
            let mut roots = vec![cwd.join(".kova/skills"), cwd.join(".claude/skills")];
            if let Some(home) = dirs::home_dir() {
                roots.push(home.join(".kova/skills"));
                roots.push(home.join(".claude/skills"));
            }
            let found = discover_skill_files_in_dirs(&roots);
            if as_json {
                println!("{}", serde_json::to_string_pretty(&found).unwrap_or_else(|_| "[]".into()));
            } else if found.is_empty() {
                println!("No skills found.");
            } else {
                for item in &found {
                    println!(
                        "{}\t{}",
                        item["name"].as_str().unwrap_or(""),
                        item["path"].as_str().unwrap_or("")
                    );
                }
            }
            EXIT_OK
        }
        "add" => {
            let Some(source) = positional.first() else {
                eprintln!("error: 'kova skill add <SOURCE>' requires a path or https:// git URL");
                return EXIT_USAGE;
            };
            let base_dir = if repo_scope {
                cwd.join(".kova")
            } else if let Some(home) = dirs::home_dir() {
                home.join(".kova")
            } else {
                cwd.join(".kova")
            };
            let src_path = Path::new(source);
            let temp_clone = if source.starts_with("https://") {
                let tmp = std::env::temp_dir().join(format!(
                    "kova-skill-clone-{}",
                    SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0)
                ));
                let status = crate::util::no_window(std::process::Command::new("git"))
                    .args(["clone", "--depth", "1", source])
                    .arg(&tmp)
                    .status();
                match status {
                    Ok(s) if s.success() => Some(tmp),
                    _ => {
                        let _ = fs::remove_dir_all(&tmp);
                        eprintln!("error: failed cloning skill source '{source}'");
                        return EXIT_RUNTIME_ERROR;
                    }
                }
            } else {
                None
            };
            let skill_file = if let Some(ref tmp) = temp_clone {
                tmp.join("SKILL.md")
            } else if src_path.is_dir() {
                src_path.join("SKILL.md")
            } else {
                src_path.to_path_buf()
            };
            let content = match fs::read_to_string(&skill_file) {
                Ok(c) => c,
                Err(e) => {
                    if let Some(tmp) = temp_clone {
                        let _ = fs::remove_dir_all(tmp);
                    }
                    eprintln!("error: failed reading '{}': {e}", skill_file.display());
                    return EXIT_RUNTIME_ERROR;
                }
            };
            if let Some(tmp) = temp_clone {
                let _ = fs::remove_dir_all(tmp);
            }
            let slug = explicit_name
                .or_else(|| {
                    source
                        .trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .map(|s| s.trim_end_matches(".git").to_string())
                })
                .unwrap_or_else(|| "skill".to_string());
            match install_skill_from_content(&base_dir, &slug, &content) {
                Ok(dest) => {
                    println!("Installed skill to {}", dest.display());
                    EXIT_OK
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    EXIT_RUNTIME_ERROR
                }
            }
        }
        other => {
            eprintln!("error: unknown skill subcommand '{other}' (expected 'list' or 'add')");
            EXIT_USAGE
        }
    }
}

pub(crate) fn add_mcp_server_to_file(
    config_path: &Path,
    id: &str,
    entry: Value,
) -> Result<(), String> {
    let clean_id = sanitize_registry_slug(id)?;
    let mut root = fs::read_to_string(config_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({ "mcpServers": {} }));
    if !root.get("mcpServers").is_some_and(Value::is_object) {
        root["mcpServers"] = json!({});
    }
    if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) {
        servers.insert(clean_id, entry);
    }
    let bytes = serde_json::to_vec_pretty(&root).map_err(|e| format!("serialize failed: {e}"))?;
    crate::util::atomic_write_bytes(config_path, &bytes)
}

fn read_mcp_servers_redacted(config_path: &Path) -> Vec<Value> {
    let Ok(raw) = fs::read_to_string(config_path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(servers) = val.get("mcpServers").and_then(Value::as_object) else {
        return Vec::new();
    };
    servers
        .iter()
        .map(|(id, cfg)| {
            let env_keys: Vec<String> = cfg
                .get("env")
                .and_then(Value::as_object)
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            json!({
                "id": id,
                "command": cfg.get("command").cloned().unwrap_or(Value::Null),
                "url": cfg.get("url").cloned().unwrap_or(Value::Null),
                "envKeys": env_keys,
                "source": config_path.display().to_string(),
            })
        })
        .collect()
}

pub fn run_mcp_command(args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    let mut cwd: Option<PathBuf> = None;
    let mut as_json = false;
    let mut cmd: Option<String> = None;
    let mut url: Option<String> = None;
    let mut cmd_args: Vec<String> = Vec::new();
    let mut positional: Vec<String> = Vec::new();
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" => {
                i += 1;
                cwd = args.get(i).map(PathBuf::from);
            }
            "--command" => {
                i += 1;
                cmd = args.get(i).cloned();
            }
            "--arg" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    cmd_args.push(v.clone());
                }
            }
            "--url" => {
                i += 1;
                url = args.get(i).cloned();
            }
            "--json" => as_json = true,
            other if !other.starts_with('-') => positional.push(other.to_string()),
            other => {
                eprintln!("error: unknown mcp option '{other}'");
                return EXIT_USAGE;
            }
        }
        i += 1;
    }
    match sub {
        "list" => {
            let mut items = Vec::new();
            let repo_dir = cwd.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            items.extend(read_mcp_servers_redacted(&repo_dir.join(".kova/mcp.json")));
            if let Some(home) = dirs::home_dir() {
                items.extend(read_mcp_servers_redacted(&home.join(".kova/mcp.json")));
            }
            if as_json {
                println!("{}", serde_json::to_string_pretty(&items).unwrap_or_else(|_| "[]".into()));
            } else if items.is_empty() {
                println!("No MCP servers configured in .kova/mcp.json.");
            } else {
                for s in &items {
                    println!(
                        "{}\t{}",
                        s["id"].as_str().unwrap_or(""),
                        s["command"]
                            .as_str()
                            .or_else(|| s["url"].as_str())
                            .unwrap_or("")
                    );
                }
            }
            EXIT_OK
        }
        "add" => {
            let Some(id) = positional.first() else {
                eprintln!("error: 'kova mcp add <ID> (--command <CMD> | --url <URL>)' requires an id");
                return EXIT_USAGE;
            };
            let entry = if let Some(u) = url {
                json!({ "url": u })
            } else if let Some(c) = cmd {
                json!({ "command": c, "args": cmd_args })
            } else {
                eprintln!("error: provide either --command <CMD> or --url <URL>");
                return EXIT_USAGE;
            };
            let target_path = if let Some(dir) = cwd {
                dir.join(".kova/mcp.json")
            } else if let Some(home) = dirs::home_dir() {
                home.join(".kova/mcp.json")
            } else {
                PathBuf::from(".kova/mcp.json")
            };
            match add_mcp_server_to_file(&target_path, id, entry) {
                Ok(()) => {
                    println!("Added MCP server '{id}' to {}", target_path.display());
                    EXIT_OK
                }
                Err(e) => {
                    eprintln!("error: {e}");
                    EXIT_RUNTIME_ERROR
                }
            }
        }
        other => {
            eprintln!("error: unknown mcp subcommand '{other}' (expected 'list' or 'add')");
            EXIT_USAGE
        }
    }
}

pub(crate) fn build_redacted_bug_report(
    cwd: Option<&Path>,
    session_id: Option<&str>,
    store: Option<&AgentStoreState>,
) -> Value {
    let mut session_summary = Value::Null;
    if let (Some(sid), Some(st)) = (session_id, store) {
        if let Ok(conn) = st.0.lock() {
            if let Ok(sess) = get_session(&conn, sid) {
                let events = list_events(&conn, sid).unwrap_or_default();
                let mut counts: std::collections::BTreeMap<String, usize> =
                    std::collections::BTreeMap::new();
                let mut last_error: Option<String> = None;
                for ev in &events {
                    *counts.entry(ev.event_type.clone()).or_insert(0) += 1;
                    if let Ok(val) = serde_json::from_str::<Value>(&ev.payload_json) {
                        if let Some(err) = val.get("error").and_then(Value::as_str) {
                            last_error = Some(crate::secrets::scrub_credential_patterns(err));
                        }
                    }
                }
                session_summary = json!({
                    "id": sess.id,
                    "title": sess.title,
                    "headSeq": sess.head_seq,
                    "eventCounts": counts,
                    "lastError": last_error,
                });
            }
        }
    }
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "cwdExists": cwd.is_some_and(Path::is_dir),
        "session": session_summary,
    })
}

pub fn run_bug_report_command(args: &[String]) -> i32 {
    let mut cwd: Option<PathBuf> = None;
    let mut session_id: Option<String> = None;
    let mut output_path: Option<PathBuf> = None;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--cwd" => {
                i += 1;
                cwd = args.get(i).map(PathBuf::from);
            }
            "--session" => {
                i += 1;
                session_id = args.get(i).cloned();
            }
            "--output" => {
                i += 1;
                output_path = args.get(i).map(PathBuf::from);
            }
            other => {
                eprintln!("error: unknown bug-report option '{other}'");
                return EXIT_USAGE;
            }
        }
        i += 1;
    }
    let store = AgentStoreState::init().ok();
    let report = build_redacted_bug_report(cwd.as_deref(), session_id.as_deref(), store.as_ref());
    let text = serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into());
    if let Some(out) = output_path {
        if let Err(e) = crate::util::atomic_write_bytes(&out, text.as_bytes()) {
            eprintln!("error: failed writing bug report: {e}");
            return EXIT_RUNTIME_ERROR;
        }
        println!("Wrote redacted diagnostic bundle to {}", out.display());
    } else {
        println!("{text}");
    }
    EXIT_OK
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachOptions {
    pub id: String,
    pub is_run: bool,
    pub url: String,
    pub token: Option<String>,
    pub after_seq: i64,
    pub json: bool,
}

fn validate_loopback_attach_url(raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| {
            CliError::Usage("attach --url must use http:// or https:// on loopback".into())
        })?;
    let host_port = rest.split('/').next().unwrap_or("");
    let host = if let Some(after_bracket) = host_port.strip_prefix('[') {
        after_bracket.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let h = host.to_ascii_lowercase();
    if h != "127.0.0.1" && h != "localhost" && h != "::1" {
        return Err(CliError::Usage(
            "attach --url must target a loopback host (127.0.0.1, localhost, or [::1])".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn parse_attach_args(args: &[String]) -> Result<AttachOptions, CliError> {
    let mut id: Option<String> = None;
    let mut is_run = false;
    let mut url = format!("http://127.0.0.1:{}", crate::daemon::DEFAULT_DAEMON_PORT);
    let mut token = std::env::var("KOVA_DAEMON_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut after_seq = 0i64;
    let mut json_mode = false;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--run" => is_run = true,
            "--json" => json_mode = true,
            "--url" => {
                let v = take_option_value(args, &mut i, "--url", None)?;
                url = validate_loopback_attach_url(&v)?;
            }
            "--token" => {
                let v = take_option_value(args, &mut i, "--token", None)?;
                token = Some(v);
            }
            "--after-seq" => {
                let v = take_option_value(args, &mut i, "--after-seq", None)?;
                after_seq = v
                    .parse::<i64>()
                    .map_err(|_| CliError::Usage("invalid --after-seq integer".into()))?;
            }
            "-h" | "--help" => return Err(CliError::Usage(USAGE.to_string())),
            other if other.starts_with('-') => {
                return Err(CliError::Usage(format!(
                    "unknown attach option '{other}'"
                )));
            }
            positional => {
                if id.is_some() {
                    return Err(CliError::Usage("attach accepts a single session or run id".into()));
                }
                id = Some(positional.trim().to_string());
            }
        }
        i += 1;
    }
    let id = id
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CliError::Usage("attach requires a session or run id".into()))?;
    Ok(AttachOptions {
        id,
        is_run,
        url,
        token,
        after_seq,
        json: json_mode,
    })
}

pub fn run_attach_command(args: &[String]) -> i32 {
    let opts = match parse_attach_args(args) {
        Ok(o) => o,
        Err(e) => {
            if e.message() == USAGE {
                println!("{USAGE}");
                return EXIT_OK;
            }
            return report_cli_usage_error(&e);
        }
    };
    let Some(token) = opts.token.as_deref() else {
        if opts.is_run {
            eprintln!("error: --run requires --token or KOVA_DAEMON_TOKEN to stream from the live daemon");
            return EXIT_USAGE;
        }
        let store = match AgentStoreState::init() {
            Ok(s) => s,
            Err(e) => return emit_runtime_error(&format!("failed to open session store: {e}"), opts.json),
        };
        let events = {
            let Ok(conn) = store.0.lock() else {
                return emit_runtime_error("session store lock poisoned", opts.json);
            };
            if let Err(e) = get_session(&conn, &opts.id) {
                return emit_runtime_error(&e, opts.json);
            }
            list_events(&conn, &opts.id).unwrap_or_default()
        };
        for ev in events.into_iter().filter(|e| e.seq > opts.after_seq) {
            if opts.json {
                let payload = serde_json::from_str::<Value>(&ev.payload_json).unwrap_or(Value::Null);
                emit_ndjson(
                    "history",
                    json!({ "seq": ev.seq, "eventType": ev.event_type, "payload": payload }),
                );
            } else {
                println!("[{}] {}", ev.seq, ev.event_type);
            }
        }
        if !opts.json {
            eprintln!("note: pass --token or set KOVA_DAEMON_TOKEN to tail live daemon events");
        }
        return EXIT_OK;
    };

    let endpoint = if opts.is_run {
        format!("{}/v1/runs/{}/stream", opts.url, opts.id)
    } else {
        format!(
            "{}/v1/sessions/{}/stream?afterSeq={}",
            opts.url, opts.id, opts.after_seq
        )
    };
    stream_daemon_sse_endpoint(&endpoint, token, opts.json, None)
}

fn stream_daemon_sse_endpoint(
    endpoint: &str,
    token: &str,
    json_mode: bool,
    output_path: Option<&Path>,
) -> i32 {
    use std::io::BufRead;
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(e) => return emit_runtime_error(&format!("http client init failed: {e}"), json_mode),
    };
    let resp = match client.get(endpoint).bearer_auth(token).send() {
        Ok(r) => r,
        Err(e) => return emit_runtime_error(&format!("failed to attach to daemon: {e}"), json_mode),
    };
    if !resp.status().is_success() {
        return emit_runtime_error(
            &format!("daemon returned HTTP {}", resp.status().as_u16()),
            json_mode,
        );
    }

    let reader = std::io::BufReader::new(resp);
    let mut cur_event = String::new();
    let mut exit_code = EXIT_OK;
    let mut accumulated = String::new();
    for line in reader.lines() {
        let Ok(line) = line else {
            break;
        };
        if let Some(ev) = line.strip_prefix("event:") {
            cur_event = ev.trim().to_string();
        } else if let Some(data_raw) = line.strip_prefix("data:") {
            let data: Value = serde_json::from_str(data_raw.trim()).unwrap_or(Value::Null);
            if cur_event == "delta" {
                if let Some(delta) = data.get("delta").and_then(Value::as_str) {
                    accumulated.push_str(delta);
                }
            }
            if json_mode {
                emit_ndjson(
                    if cur_event.is_empty() { "message" } else { &cur_event },
                    data.clone(),
                );
            } else {
                match cur_event.as_str() {
                    "delta" => {
                        if let Some(delta) = data.get("delta").and_then(Value::as_str) {
                            print!("{delta}");
                            let _ = std::io::stdout().flush();
                        }
                    }
                    "tool_call" => {
                        let tool = data.get("tool").and_then(Value::as_str).unwrap_or("tool");
                        let summary = data.get("summary").and_then(Value::as_str).unwrap_or("");
                        println!("\n[{tool}] {summary}");
                    }
                    "history" => {
                        let seq = data.get("seq").and_then(Value::as_i64).unwrap_or(0);
                        let kind = data.get("eventType").and_then(Value::as_str).unwrap_or("event");
                        println!("[history {seq}] {kind}");
                    }
                    "done" => {
                        println!();
                    }
                    _ => {}
                }
            }
            if cur_event == "done" {
                match data.get("status").and_then(Value::as_str) {
                    Some("cancelled") => exit_code = EXIT_CANCELLED,
                    Some("failed") | Some("incomplete") => exit_code = EXIT_RUNTIME_ERROR,
                    _ => exit_code = EXIT_OK,
                }
            }
            cur_event.clear();
        }
    }
    if let Some(path) = output_path {
        if let Err(e) = write_output_atomic(path, &accumulated) {
            return emit_runtime_error(&format!("failed writing --output: {e}"), json_mode);
        }
    }
    exit_code
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DaemonCliOptions {
    pub port: u16,
    pub print_token: bool,
}

pub fn parse_daemon_args(args: &[String]) -> Result<DaemonCliOptions, CliError> {
    let mut port = crate::daemon::DEFAULT_DAEMON_PORT;
    let mut print_token = false;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--print-token" => print_token = true,
            "--port" => {
                let v = take_option_value(args, &mut i, "--port", None)?;
                port = v
                    .parse::<u16>()
                    .map_err(|_| CliError::Usage("invalid --port value".into()))?;
            }
            "-h" | "--help" => return Err(CliError::Usage(USAGE.to_string())),
            other => {
                return Err(CliError::Usage(format!("unknown daemon option '{other}'")));
            }
        }
        i += 1;
    }
    Ok(DaemonCliOptions { port, print_token })
}

pub fn run_daemon_command(args: &[String]) -> i32 {
    let opts = match parse_daemon_args(args) {
        Ok(o) => o,
        Err(e) => {
            if e.message() == USAGE {
                println!("{USAGE}");
                return EXIT_OK;
            }
            return report_cli_usage_error(&e);
        }
    };
    let store = match AgentStoreState::init() {
        Ok(s) => s,
        Err(e) => return emit_runtime_error(&format!("failed to open session store: {e}"), false),
    };
    let engine = AgentEngineState::default();
    let (port, token, state) = match crate::daemon::start_headless_daemon(opts.port, engine, store) {
        Ok(v) => v,
        Err(e) => return emit_runtime_error(&e, false),
    };
    println!("KOVA daemon listening on http://127.0.0.1:{port}");
    if opts.print_token {
        println!("KOVA_DAEMON_TOKEN={token}");
    }
    let _ = std::io::stdout().flush();
    // Wait until stdin closes (EOF) to shut down cleanly.
    let mut buf = [0u8; 64];
    let stdin = std::io::stdin();
    let mut lock = stdin.lock();
    while let Ok(n) = lock.read(&mut buf) {
        if n == 0 {
            break;
        }
    }
    state.stop();
    EXIT_OK
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayCliOptions {
    pub session_id: String,
    pub from_file: Option<PathBuf>,
    pub export_path: Option<PathBuf>,
    pub permission_mode: PermissionMode,
    pub compact_budget_bytes: Option<usize>,
    pub json: bool,
}

pub fn parse_replay_args(args: &[String]) -> Result<ReplayCliOptions, CliError> {
    let mut session_id: Option<String> = None;
    let mut from_file: Option<PathBuf> = None;
    let mut export_path: Option<PathBuf> = None;
    let mut permission_mode = PermissionMode::Ask;
    let mut compact_budget_bytes: Option<usize> = None;
    let mut json_mode = false;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => json_mode = true,
            "--from-file" => {
                let v = take_option_value(args, &mut i, "--from-file", None)?;
                from_file = Some(PathBuf::from(v));
            }
            "--export" => {
                let v = take_option_value(args, &mut i, "--export", None)?;
                export_path = Some(PathBuf::from(v));
            }
            "--permission-mode" => {
                let v = take_option_value(args, &mut i, "--permission-mode", None)?;
                permission_mode = parse_permission_mode(&v)?;
            }
            "--compact-budget" => {
                let v = take_option_value(args, &mut i, "--compact-budget", None)?;
                compact_budget_bytes = Some(
                    v.parse::<usize>()
                        .map_err(|_| CliError::Usage("invalid --compact-budget integer".into()))?,
                );
            }
            "-h" | "--help" => return Err(CliError::Usage(USAGE.to_string())),
            other if other.starts_with('-') => {
                return Err(CliError::Usage(format!("unknown replay option '{other}'")));
            }
            positional => {
                if session_id.is_some() {
                    return Err(CliError::Usage("replay accepts a single session id".into()));
                }
                session_id = Some(positional.trim().to_string());
            }
        }
        i += 1;
    }
    let session_id = session_id.unwrap_or_default();
    if session_id.is_empty() && from_file.is_none() {
        return Err(CliError::Usage(
            "replay requires a <SESSION_ID> or --from-file <PATH>".into(),
        ));
    }
    Ok(ReplayCliOptions {
        session_id,
        from_file,
        export_path,
        permission_mode,
        compact_budget_bytes,
        json: json_mode,
    })
}

pub fn run_replay_command(args: &[String]) -> i32 {
    let opts = match parse_replay_args(args) {
        Ok(o) => o,
        Err(e) => {
            if e.message() == USAGE {
                println!("{USAGE}");
                return EXIT_OK;
            }
            return report_cli_usage_error(&e);
        }
    };
    let recording = if let Some(path) = opts.from_file.as_ref() {
        let raw = match fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) => return emit_runtime_error(&format!("failed to read recording: {e}"), opts.json),
        };
        match serde_json::from_str::<crate::replay::SessionRecording>(&raw) {
            Ok(r) => r,
            Err(e) => return emit_runtime_error(&format!("invalid recording JSON: {e}"), opts.json),
        }
    } else {
        let store = match AgentStoreState::init() {
            Ok(s) => s,
            Err(e) => return emit_runtime_error(&format!("failed to open store: {e}"), opts.json),
        };
        let Ok(conn) = store.0.lock() else {
            return emit_runtime_error("store lock poisoned", opts.json);
        };
        match crate::replay::export_session_recording(&conn, &opts.session_id) {
            Ok(r) => r,
            Err(e) => return emit_runtime_error(&e, opts.json),
        }
    };
    if let Some(out_path) = opts.export_path.as_ref() {
        let serialized = serde_json::to_string_pretty(&recording).unwrap_or_else(|_| "{}".into());
        if let Err(e) = crate::util::atomic_write_bytes(out_path, serialized.as_bytes()) {
            return emit_runtime_error(&format!("failed to export recording: {e}"), opts.json);
        }
    }
    let report = crate::replay::replay_session_offline(
        &recording,
        &crate::replay::ReplayConfig {
            permission_mode: opts.permission_mode,
            compact_budget_bytes: opts.compact_budget_bytes,
        },
    );
    if opts.json {
        println!("{}", serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into()));
    } else {
        println!(
            "Session: {} (chain_verified={})",
            report.session_id, report.chain_verified
        );
        println!(
            "Turns: {} | Tool calls: {} | Approvals required: {}",
            report.total_turns,
            report.total_tool_calls,
            report.approval_required_calls.len()
        );
        if report.compaction_bytes_saved > 0 {
            println!(
                "Compaction: {} -> {} bytes (saved {} bytes)",
                report.compaction_before_bytes,
                report.compaction_after_bytes,
                report.compaction_bytes_saved
            );
        }
    }
    EXIT_OK
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncCliCommand {
    Export {
        workspace_id: String,
        output_path: PathBuf,
        passphrase: Option<String>,
    },
    Import {
        input_path: PathBuf,
        passphrase: Option<String>,
        json: bool,
    },
}

pub fn parse_sync_args(args: &[String]) -> Result<SyncCliCommand, CliError> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let mut workspace_id: Option<String> = None;
    let mut output_path: Option<PathBuf> = None;
    let mut input_path: Option<PathBuf> = None;
    let mut passphrase = std::env::var("KOVA_SYNC_PASSPHRASE")
        .ok()
        .filter(|s| !s.is_empty());
    let mut json_mode = false;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--workspace" => {
                workspace_id = Some(take_option_value(args, &mut i, "--workspace", None)?);
            }
            "--output" => {
                output_path = Some(PathBuf::from(take_option_value(args, &mut i, "--output", None)?));
            }
            "--input" => {
                input_path = Some(PathBuf::from(take_option_value(args, &mut i, "--input", None)?));
            }
            "--passphrase" => {
                passphrase = Some(take_option_value(args, &mut i, "--passphrase", None)?);
            }
            "--json" => json_mode = true,
            "-h" | "--help" => return Err(CliError::Usage(USAGE.to_string())),
            other => {
                return Err(CliError::Usage(format!("unknown sync option '{other}'")));
            }
        }
        i += 1;
    }
    match sub {
        "export" => {
            let ws = workspace_id
                .ok_or_else(|| CliError::Usage("sync export requires --workspace <WS>".into()))?;
            let out = output_path
                .ok_or_else(|| CliError::Usage("sync export requires --output <PATH>".into()))?;
            Ok(SyncCliCommand::Export {
                workspace_id: ws,
                output_path: out,
                passphrase,
            })
        }
        "import" => {
            let inp = input_path
                .ok_or_else(|| CliError::Usage("sync import requires --input <PATH>".into()))?;
            Ok(SyncCliCommand::Import {
                input_path: inp,
                passphrase,
                json: json_mode,
            })
        }
        _ => Err(CliError::Usage(
            "sync subcommand must be 'export' or 'import'".into(),
        )),
    }
}

pub fn run_sync_command(args: &[String]) -> i32 {
    let cmd = match parse_sync_args(args) {
        Ok(c) => c,
        Err(e) => {
            if e.message() == USAGE {
                println!("{USAGE}");
                return EXIT_OK;
            }
            return report_cli_usage_error(&e);
        }
    };
    let store = match AgentStoreState::init() {
        Ok(s) => s,
        Err(e) => return emit_runtime_error(&format!("failed to open store: {e}"), false),
    };
    match cmd {
        SyncCliCommand::Export {
            workspace_id,
            output_path,
            passphrase,
        } => {
            let Some(pass) = passphrase else {
                eprintln!("error: sync export requires --passphrase or KOVA_SYNC_PASSPHRASE");
                return EXIT_USAGE;
            };
            let Ok(conn) = store.0.lock() else {
                return emit_runtime_error("store lock poisoned", false);
            };
            let env = match crate::sync_bundle::export_sync_bundle(&conn, &workspace_id, &pass) {
                Ok(e) => e,
                Err(e) => return emit_runtime_error(&e, false),
            };
            let bytes = serde_json::to_vec_pretty(&env).unwrap_or_default();
            if let Err(e) = crate::util::atomic_write_bytes(&output_path, &bytes) {
                return emit_runtime_error(&format!("failed writing sync bundle: {e}"), false);
            }
            println!(
                "Exported {} sessions and {} memories to {}",
                env.session_count,
                env.memory_count,
                output_path.display()
            );
            EXIT_OK
        }
        SyncCliCommand::Import {
            input_path,
            passphrase,
            json,
        } => {
            let Some(pass) = passphrase else {
                eprintln!("error: sync import requires --passphrase or KOVA_SYNC_PASSPHRASE");
                return EXIT_USAGE;
            };
            let raw = match fs::read_to_string(&input_path) {
                Ok(s) => s,
                Err(e) => return emit_runtime_error(&format!("failed reading bundle: {e}"), json),
            };
            let env: crate::sync_bundle::SyncBundleEnvelope = match serde_json::from_str(&raw) {
                Ok(v) => v,
                Err(e) => return emit_runtime_error(&format!("invalid bundle JSON: {e}"), json),
            };
            let Ok(conn) = store.0.lock() else {
                return emit_runtime_error("store lock poisoned", json);
            };
            match crate::sync_bundle::import_sync_bundle(&conn, &env, &pass) {
                Ok(summary) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&summary).unwrap_or_else(|_| "{}".into())
                        );
                    } else {
                        println!(
                            "Imported {} sessions ({} skipped), {} memories ({} skipped)",
                            summary.sessions_imported,
                            summary.sessions_skipped,
                            summary.memories_imported,
                            summary.memories_skipped
                        );
                    }
                    EXIT_OK
                }
                Err(e) => emit_runtime_error(&e, json),
            }
        }
    }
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
        Some("sessions") => run_sessions_command(&args[2..]),
        Some("doctor") => run_doctor_command(&args[2..]),
        Some("acp") => crate::acp::run_acp_stdio(),
        Some("tui") => crate::tui::run_tui_command(&args[2..]),
        Some("skill") => run_skill_command(&args[2..]),
        Some("mcp") => run_mcp_command(&args[2..]),
        Some("bug-report") => run_bug_report_command(&args[2..]),
        Some("login") => run_login_command(&args[2..]),
        Some("stats") => run_stats_command(&args[2..]),
        Some("attach") => run_attach_command(&args[2..]),
        Some("daemon") => run_daemon_command(&args[2..]),
        Some("replay") => run_replay_command(&args[2..]),
        Some("sync") => run_sync_command(&args[2..]),
        Some("-h") | Some("--help") | Some("help") | None => {
            print!("{USAGE}");
            EXIT_OK
        }
        Some(other) => {
            eprintln!("error: unknown command '{other}'. Expected 'run', 'sessions', 'doctor', 'acp', 'skill', 'mcp', or 'bug-report'.");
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

    #[test]
    fn parses_extended_run_flags_and_rejects_invalid_values() {
        let opts = parse_run_args(&strings(&[
            "review",
            "--session",
            "esess_123",
            "--agent=reviewer",
            "--effort",
            "High",
            "--max-turns=7",
            "--output",
            "/tmp/out/result.md",
            "--json",
        ]))
        .unwrap();
        assert_eq!(opts.session.as_deref(), Some("esess_123"));
        assert_eq!(opts.agent.as_deref(), Some("reviewer"));
        assert_eq!(opts.effort.as_deref(), Some("high"));
        assert_eq!(opts.max_turns, Some(7));
        assert_eq!(opts.output, Some(PathBuf::from("/tmp/out/result.md")));
        assert!(!opts.continue_latest);
        assert_eq!(opts.prompt.as_deref(), Some("review"));

        let cont = parse_run_args(&strings(&["--continue"])).unwrap();
        assert!(cont.continue_latest);

        assert!(parse_run_args(&strings(&["--session", "a", "--continue"])).is_err());
        assert!(parse_run_args(&strings(&["--effort", "extreme"])).is_err());
        assert!(parse_run_args(&strings(&["--max-turns", "0"])).is_err());
        assert!(parse_run_args(&strings(&["--max-turns", "abc"])).is_err());
        assert!(parse_run_args(&strings(&["--agent"])).is_err());
        assert!(parse_run_args(&strings(&["--output", ""])).is_err());
    }

    #[test]
    fn resolves_explicit_and_latest_session_for_cwd() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let cwd = "/tmp/kova-cli-session-test";
        let (s1, s2, other) = {
            let conn = store.0.lock().unwrap();
            let s1 = crate::agent_store::create_session(&conn, "cli", "first", cwd, "openai-api", "gpt-5").unwrap();
            let s2 = crate::agent_store::create_session(&conn, "cli", "second", cwd, "openai-api", "gpt-5").unwrap();
            let other = crate::agent_store::create_session(&conn, "cli", "other repo", "/tmp/other", "openai-api", "gpt-5").unwrap();
            conn.execute(
                "UPDATE agent_sessions SET updated_at_ms = 100 WHERE id = ?1",
                params![s1.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE agent_sessions SET updated_at_ms = 200 WHERE id = ?1",
                params![s2.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE agent_sessions SET updated_at_ms = 300 WHERE id = ?1",
                params![other.id],
            )
            .unwrap();
            (s1, s2, other)
        };
        assert_eq!(
            resolve_run_session(&store, Some(&s1.id), false, Path::new(cwd)).unwrap(),
            Some(s1.id.clone())
        );
        assert_eq!(
            resolve_run_session(&store, None, true, Path::new(cwd)).unwrap(),
            Some(s2.id.clone())
        );
        assert!(resolve_run_session(&store, Some("missing"), false, Path::new(cwd)).is_err());
        assert!(resolve_run_session(&store, None, true, Path::new("/tmp/nope")).is_err());
        let _ = other;
        assert_eq!(resolve_run_session(&store, None, false, Path::new(cwd)).unwrap(), None);
    }

    #[test]
    fn output_writes_atomically_and_overwrites() {
        let dir = std::env::temp_dir().join(format!(
            "kova-cli-output-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let path = dir.join("nested").join("result.md");
        write_output_atomic(&path, "first").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "first");
        write_output_atomic(&path, "second").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "second");
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_sessions_and_doctor_reports() {
        let session = SessionSummary {
            id: "esess_1".into(),
            workspace_id: "cli".into(),
            title: "demo".into(),
            repo_cwd: "/tmp/demo".into(),
            provider_id: "openai-api".into(),
            model: "gpt-5".into(),
            head_seq: 2,
            forked_from_session_id: None,
            forked_from_seq: None,
            created_at_ms: 1,
            updated_at_ms: 2,
        };
        let list = format_sessions_list(std::slice::from_ref(&session), false);
        assert!(list.contains("esess_1"));
        assert!(list.contains("demo"));
        let json_list = format_sessions_list(std::slice::from_ref(&session), true);
        assert!(serde_json::from_str::<Value>(&json_list).unwrap().is_array());
        let show = format_session_show(&session, &[], false);
        assert!(show.contains("id: esess_1"));
        let show_json = format_session_show(&session, &[], true);
        assert_eq!(
            serde_json::from_str::<Value>(&show_json).unwrap()["session"]["id"],
            "esess_1"
        );

        let report = json!({
            "platform": "linux",
            "activeRuns": 0,
            "warmMcpSessions": 1,
            "repo": { "exists": true, "isGitRepo": true, "stack": "Rust" },
            "tools": { "git": true, "rg": false }
        });
        let human = format_doctor_report(&report, false);
        assert!(human.contains("platform: linux"));
        assert!(human.contains("git=true"));
        let json_report = format_doctor_report(&report, true);
        assert_eq!(
            serde_json::from_str::<Value>(&json_report).unwrap()["platform"],
            "linux"
        );
    }

    #[test]
    fn skill_mcp_and_bug_report_helpers_work_and_redact() {
        let dir = std::env::temp_dir().join(format!(
            "kova-cli-platform-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let dest = install_skill_from_content(&dir, "my-skill!", "---\nname: my-skill\n---\n# Hi\n").unwrap();
        assert!(dest.is_file());
        let listed = discover_skill_files_in_dirs(&[dir.join("skills")]);
        assert_eq!(listed.len(), 1);
        assert!(install_skill_from_content(&dir, "bad", "apiKey=sk-1234567890abcdefghijklmnop").is_err());

        let mcp_path = dir.join(".kova/mcp.json");
        add_mcp_server_to_file(&mcp_path, "fs", json!({ "command": "npx", "args": ["-y", "server"], "env": { "SECRET_TOKEN": "hidden" } })).unwrap();
        let servers = read_mcp_servers_redacted(&mcp_path);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["id"], "fs");
        assert_eq!(servers[0]["envKeys"], json!(["SECRET_TOKEN"]));
        assert!(!servers[0].to_string().contains("hidden"));

        let report = build_redacted_bug_report(Some(&dir), None, None);
        assert_eq!(report["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(report["cwdExists"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    fn cli_tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kova-cli-{tag}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cli_skill_add_returns_ok_and_writes_skill_file() {
        let dir = cli_tmp_dir("skill-add");
        fs::write(dir.join("my-skill.md"), "---\nname: my-skill\n---\n# Hi\n").unwrap();
        let source = dir.join("my-skill.md").to_str().unwrap().to_string();
        let code = run_skill_command(&[
            "add".to_string(),
            source,
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
            "--repo".to_string(),
        ]);
        assert_eq!(code, EXIT_OK, "skill add should succeed");
        let skills_root = dir.join(".kova").join("skills");
        let mut found = false;
        if let Ok(entries) = fs::read_dir(&skills_root) {
            for e in entries.flatten() {
                if e.path().join("SKILL.md").is_file() {
                    found = true;
                }
            }
        }
        assert!(found, "no installed SKILL.md found under {:?}", skills_root);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_skill_add_returns_usage_on_missing_source() {
        let dir = cli_tmp_dir("skill-add-usage");
        let code = run_skill_command(&[
            "add".to_string(),
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
        ]);
        assert_eq!(code, EXIT_USAGE, "skill add without source should be usage error");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_mcp_add_and_list_return_ok() {
        let dir = cli_tmp_dir("mcp-add-list");
        let code = run_mcp_command(&[
            "add".to_string(),
            "fs".to_string(),
            "--command".to_string(),
            "npx".to_string(),
            "--arg".to_string(),
            "-y".to_string(),
            "--arg".to_string(),
            "server".to_string(),
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
        ]);
        assert_eq!(code, EXIT_OK, "mcp add should succeed");
        let code = run_mcp_command(&[
            "list".to_string(),
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
            "--json".to_string(),
        ]);
        assert_eq!(code, EXIT_OK, "mcp list should succeed");
        let mcp_path = dir.join(".kova/mcp.json");
        let servers = read_mcp_servers_redacted(&mcp_path);
        assert!(
            servers.iter().any(|s| s["id"] == "fs"),
            "added fs server missing: {servers:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_mcp_add_returns_usage_on_missing_command_and_url() {
        let dir = cli_tmp_dir("mcp-add-usage");
        let code = run_mcp_command(&[
            "add".to_string(),
            "fs".to_string(),
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
        ]);
        assert_eq!(
            code,
            EXIT_USAGE,
            "mcp add without command/url should be usage error"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_stats_returns_ok() {
        let code = run_stats_command(&["--json".to_string()]);
        assert_eq!(code, EXIT_OK, "stats --json should succeed");
    }

    #[test]
    fn cli_bug_report_returns_ok_and_redacts() {
        let dir = cli_tmp_dir("bug-report");
        let code = run_bug_report_command(&[
            "--cwd".to_string(),
            dir.to_str().unwrap().to_string(),
        ]);
        assert_eq!(code, EXIT_OK, "bug-report should succeed");
        let report = build_redacted_bug_report(Some(&dir), None, None);
        assert_eq!(report["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(report["cwdExists"], true);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_attach_args_handles_session_run_after_seq_and_json() {
        let opts = parse_attach_args(&[
            "esess-123".into(),
            "--run".into(),
            "--after-seq".into(),
            "7".into(),
            "--json".into(),
            "--url".into(),
            "http://127.0.0.1:48129/".into(),
        ])
        .unwrap();
        assert_eq!(opts.id, "esess-123");
        assert!(opts.is_run);
        assert_eq!(opts.after_seq, 7);
        assert!(opts.json);
        assert_eq!(opts.url, "http://127.0.0.1:48129");
    }

    #[test]
    fn attach_rejects_non_loopback_url() {
        let err = parse_attach_args(&[
            "esess-123".into(),
            "--url".into(),
            "https://evil.example.com:48129".into(),
        ])
        .unwrap_err();
        assert!(err.message().contains("loopback"));
    }

    #[test]
    fn parse_daemon_and_replay_args_work() {
        let d = parse_daemon_args(&["--port".into(), "49000".into(), "--print-token".into()]).unwrap();
        assert_eq!(d.port, 49000);
        assert!(d.print_token);

        let r = parse_replay_args(&[
            "esess-99".into(),
            "--permission-mode".into(),
            "accept_edits".into(),
            "--compact-budget".into(),
            "2048".into(),
            "--json".into(),
        ])
        .unwrap();
        assert_eq!(r.session_id, "esess-99");
        assert_eq!(r.permission_mode, PermissionMode::AcceptEdits);
        assert_eq!(r.compact_budget_bytes, Some(2048));
        assert!(r.json);
    }

    #[test]
    fn parse_run_args_accepts_loopback_daemon_and_rejects_remote() {
        let opts = parse_run_args(&[
            "--daemon".into(),
            "http://127.0.0.1:48129/".into(),
            "--token".into(),
            "tok123".into(),
            "hello".into(),
        ])
        .unwrap();
        assert_eq!(opts.daemon.as_deref(), Some("http://127.0.0.1:48129"));
        assert_eq!(opts.token.as_deref(), Some("tok123"));
        assert_eq!(opts.prompt.as_deref(), Some("hello"));

        let err = parse_run_args(&[
            "--daemon".into(),
            "https://remote.example.com".into(),
            "hello".into(),
        ])
        .unwrap_err();
        assert!(err.message().contains("loopback"));
    }

    #[test]
    fn parse_sync_args_handles_export_and_import() {
        let exp = parse_sync_args(&[
            "export".into(),
            "--workspace".into(),
            "ws1".into(),
            "--output".into(),
            "/tmp/out.kova-sync".into(),
            "--passphrase".into(),
            "secret-pass".into(),
        ])
        .unwrap();
        assert_eq!(
            exp,
            SyncCliCommand::Export {
                workspace_id: "ws1".into(),
                output_path: PathBuf::from("/tmp/out.kova-sync"),
                passphrase: Some("secret-pass".into()),
            }
        );

        let imp = parse_sync_args(&[
            "import".into(),
            "--input".into(),
            "/tmp/out.kova-sync".into(),
            "--passphrase".into(),
            "secret-pass".into(),
            "--json".into(),
        ])
        .unwrap();
        assert_eq!(
            imp,
            SyncCliCommand::Import {
                input_path: PathBuf::from("/tmp/out.kova-sync"),
                passphrase: Some("secret-pass".into()),
                json: true,
            }
        );
    }
}
