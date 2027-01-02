//! Interactive full-screen terminal UI (`kova tui`).
//!
//! Connects either to the embedded local engine or to a shared `kova daemon`
//! and provides streaming markdown/diff rendering, tool approval prompts,
//! cancel/steer controls, slash commands, and keyboard navigation.

use crate::agent_engine::{
    approve_engine_run_inner, cancel_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, steer_engine_run_inner, AgentEngineState, ApprovalDecision,
    EngineRunSnapshot, EngineRunStatus, PermissionMode,
};
use crate::agent_store::AgentStoreState;
use crate::cli::{parse_permission_mode, CliError, EXIT_CANCELLED, EXIT_OK, EXIT_RUNTIME_ERROR, EXIT_USAGE};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::process::Command as ProcessCommand;
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const TUI_USAGE: &str = r#"KOVA interactive terminal UI

USAGE:
    kova tui [OPTIONS]

OPTIONS:
    --cwd <DIR>                 Working directory / repository root (default: current directory)
    --provider <PROVIDER>       Provider id (default: openai-api)
    --model <MODEL>             Model id (default: provider default model)
    --permission-mode <MODE>    plan | ask | manual | accept_edits (default: ask)
    --session <ID>              Resume a specific SQLite session id
    --url <URL>                 Attach to a shared `kova daemon` (loopback http(s) URL)
    --token <TOKEN>             Daemon bearer token (or KOVA_DAEMON_TOKEN env)
    --daemon                    Use the shared daemon at the default loopback URL
    --once <PROMPT>             Run one prompt non-interactively (no full-screen UI)
    -h, --help                  Print this help

INTERACTIVE KEYS:
    Enter                       Send prompt (or run slash command)
    Tab                         Toggle prompt / steer input focus
    Esc                         Cancel the active run
    Ctrl+C                      Quit
    Up / Down                   Prompt history
    PgUp / PgDn                 Scroll transcript
    Left / Right + Enter        Select tool approval decision (or press y / a / n)

SLASH COMMANDS:
    /help  /new  /clear  /cancel  /steer <text>  /model <id>  /mode <mode>  /quit
"#;

const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:48129";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TuiOptions {
    pub cwd: Option<PathBuf>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub session: Option<String>,
    pub url: Option<String>,
    pub token: Option<String>,
    pub daemon: bool,
    pub once: Option<String>,
}

fn validate_loopback_url(raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| CliError::Usage("tui --url must use http:// or https:// on loopback".into()))?;
    let host_port = rest.split('/').next().unwrap_or("");
    let host = if let Some(after) = host_port.strip_prefix('[') {
        after.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let h = host.to_ascii_lowercase();
    if h != "127.0.0.1" && h != "localhost" && h != "::1" {
        return Err(CliError::Usage(
            "tui --url must target a loopback host (127.0.0.1, localhost, or [::1])".into(),
        ));
    }
    Ok(trimmed.to_string())
}

fn take_val(args: &[String], i: &mut usize, flag: &str, inline: Option<&str>) -> Result<String, CliError> {
    if let Some(v) = inline {
        let t = v.trim();
        if !t.is_empty() {
            return Ok(t.to_string());
        }
        return Err(CliError::Usage(format!("{flag} requires a non-empty value")));
    }
    *i += 1;
    let Some(v) = args.get(*i) else {
        return Err(CliError::Usage(format!("{flag} requires a value")));
    };
    let t = v.trim();
    if t.is_empty() {
        return Err(CliError::Usage(format!("{flag} requires a non-empty value")));
    }
    Ok(t.to_string())
}

pub fn parse_tui_args(args: &[String]) -> Result<TuiOptions, CliError> {
    let env_token = std::env::var("KOVA_DAEMON_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut opts = TuiOptions {
        token: env_token,
        ..TuiOptions::default()
    };
    let mut i = 0usize;
    while i < args.len() {
        let token = &args[i];
        let (flag, inline) = match token.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (token.as_str(), None),
        };
        match flag {
            "--cwd" => opts.cwd = Some(PathBuf::from(take_val(args, &mut i, "--cwd", inline)?)),
            "--provider" => opts.provider = Some(take_val(args, &mut i, "--provider", inline)?),
            "--model" => opts.model = Some(take_val(args, &mut i, "--model", inline)?),
            "--permission-mode" => {
                let raw = take_val(args, &mut i, "--permission-mode", inline)?;
                parse_permission_mode(&raw)?;
                opts.permission_mode = Some(raw.to_ascii_lowercase().replace('-', "_"));
            }
            "--session" => opts.session = Some(take_val(args, &mut i, "--session", inline)?),
            "--url" => {
                let raw = take_val(args, &mut i, "--url", inline)?;
                opts.url = Some(validate_loopback_url(&raw)?);
            }
            "--token" => opts.token = Some(take_val(args, &mut i, "--token", inline)?),
            "--once" => opts.once = Some(take_val(args, &mut i, "--once", inline)?),
            "--daemon" => {
                opts.daemon = true;
                if opts.url.is_none() {
                    opts.url = Some(DEFAULT_DAEMON_URL.to_string());
                }
            }
            "-h" | "--help" => return Err(CliError::Usage(TUI_USAGE.to_string())),
            other if other.starts_with('-') => {
                return Err(CliError::Usage(format!(
                    "unknown tui option '{other}'. Run 'kova tui --help' for usage."
                )));
            }
            other => {
                return Err(CliError::Usage(format!(
                    "unexpected positional argument '{other}' (use --once <PROMPT> for one-shot runs)"
                )));
            }
        }
        i += 1;
    }
    if opts.url.is_some() && opts.token.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
        return Err(CliError::Usage(
            "tui --url/--daemon requires --token or KOVA_DAEMON_TOKEN".into(),
        ));
    }
    Ok(opts)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TuiApproval {
    #[serde(default)]
    call_id: String,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    args_preview: String,
    #[serde(default)]
    allow_accept_edits: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct TuiDiff {
    #[serde(default)]
    path: String,
    #[serde(default)]
    added: usize,
    #[serde(default)]
    removed: usize,
    #[serde(default)]
    diff: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TuiTool {
    #[serde(default)]
    name: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    running: bool,
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    change: Option<TuiDiff>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TuiSnapshot {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    #[allow(dead_code)]
    turns: usize,
    #[serde(default)]
    #[allow(dead_code)]
    max_turns: usize,
    #[serde(default)]
    text: String,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    pending_approval: Option<TuiApproval>,
    #[serde(default)]
    tool_calls: Vec<TuiTool>,
}

impl TuiSnapshot {
    fn from_engine(s: &EngineRunSnapshot) -> Self {
        let status = match s.status {
            EngineRunStatus::Running => "running",
            EngineRunStatus::AwaitingApproval => "awaiting_approval",
            EngineRunStatus::Completed => "completed",
            EngineRunStatus::Limited => "limited",
            EngineRunStatus::Incomplete => "incomplete",
            EngineRunStatus::Failed => "failed",
            EngineRunStatus::Cancelled => "cancelled",
        };
        Self {
            session_id: s.session_id.clone(),
            status: status.to_string(),
            turns: s.turns,
            max_turns: s.max_turns,
            text: s.text.clone(),
            error: s.error.clone(),
            done: s.done,
            pending_approval: s.pending_approval.as_ref().map(|p| TuiApproval {
                call_id: p.call_id.clone(),
                tool_name: p.tool_name.clone(),
                summary: p.summary.clone(),
                args_preview: p.args_preview.clone(),
                allow_accept_edits: p.allow_accept_edits,
            }),
            tool_calls: s
                .tool_calls
                .iter()
                .map(|t| TuiTool {
                    name: t.name.clone(),
                    summary: t.summary.clone(),
                    running: t.running,
                    ok: t.ok,
                    change: t.change.as_ref().map(|c| TuiDiff {
                        path: c.path.clone(),
                        added: c.added,
                        removed: c.removed,
                        diff: c.diff.clone(),
                    }),
                })
                .collect(),
        }
    }
}

/// Renders markdown into ANSI-styled lines for the transcript area.
pub fn render_markdown_ansi(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_code = false;
    for raw in text.replace('\r', "").lines() {
        let line = raw.trim_end();
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            in_code = !in_code;
            out.push("\x1b[2;36m```\x1b[0m".to_string());
            continue;
        }
        if in_code {
            out.push(format!("\x1b[36m{line}\x1b[0m"));
            continue;
        }
        if trimmed.starts_with('#') {
            let heading = trimmed.trim_start_matches('#').trim();
            out.push(format!("\x1b[1;33m{heading}\x1b[0m"));
        } else if trimmed.starts_with("- ") || trimmed.starts_with("* ") {
            out.push(format!("\x1b[33m•\x1b[0m {}", &trimmed[2..]));
        } else if trimmed.starts_with('>') {
            out.push(format!("\x1b[2;37m{line}\x1b[0m"));
        } else {
            out.push(stylize_inline_code(line));
        }
    }
    out
}

fn stylize_inline_code(line: &str) -> String {
    let mut out = String::new();
    let mut parts = line.split('`');
    if let Some(first) = parts.next() {
        out.push_str(first);
    }
    for (idx, part) in parts.enumerate() {
        if idx % 2 == 0 {
            out.push_str(&format!("\x1b[36m{part}\x1b[0m"));
        } else {
            out.push_str(part);
        }
    }
    out
}

/// Renders a unified diff with green additions and red removals.
pub fn render_diff_ansi(diff: &str) -> Vec<String> {
    diff.replace('\r', "")
        .lines()
        .map(|line| {
            if line.starts_with("+++") || line.starts_with("---") {
                format!("\x1b[2m{line}\x1b[0m")
            } else if line.starts_with("@@") {
                format!("\x1b[36m{line}\x1b[0m")
            } else if line.starts_with('+') {
                format!("\x1b[32m{line}\x1b[0m")
            } else if line.starts_with('-') {
                format!("\x1b[31m{line}\x1b[0m")
            } else {
                line.to_string()
            }
        })
        .collect()
}

pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Key {
    Char(char),
    Enter,
    Backspace,
    Tab,
    Esc,
    CtrlC,
    Up,
    Down,
    Left,
    Right,
    PageUp,
    PageDown,
    Unknown,
}

fn parse_keys(bytes: &[u8]) -> Vec<Key> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            0x03 => out.push(Key::CtrlC),
            b'\r' | b'\n' => out.push(Key::Enter),
            0x7f | 0x08 => out.push(Key::Backspace),
            b'\t' => out.push(Key::Tab),
            0x1b => {
                if i + 2 < bytes.len() && bytes[i + 1] == b'[' {
                    let code = bytes[i + 2];
                    out.push(match code {
                        b'A' => Key::Up,
                        b'B' => Key::Down,
                        b'C' => Key::Right,
                        b'D' => Key::Left,
                        b'5' => { i += 1; Key::PageUp }
                        b'6' => { i += 1; Key::PageDown }
                        _ => Key::Unknown,
                    });
                    i += 3;
                    // consume optional trailing '~'
                    if i < bytes.len() && bytes[i] == b'~' {
                        i += 1;
                    }
                    continue;
                }
                out.push(Key::Esc);
            }
            b if (0x20..0x7f).contains(&b) => out.push(Key::Char(b as char)),
            _ => {
                // decode UTF-8 char
                let s = String::from_utf8_lossy(&bytes[i..]);
                if let Some(ch) = s.chars().next() {
                    out.push(Key::Char(ch));
                    i += ch.len_utf8();
                    continue;
                }
                out.push(Key::Unknown);
            }
        }
        i += 1;
    }
    out
}

struct RawTerminal {
    active: bool,
    saved_stty: Option<String>,
}

impl RawTerminal {
    fn enter() -> Result<Self, String> {
        if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
            return Err("kova tui requires an interactive terminal (use --once <PROMPT> for scripts)".into());
        }
        let saved = ProcessCommand::new("stty")
            .arg("-g")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty());
        let _ = ProcessCommand::new("stty")
            .args(["raw", "-echo"])
            .status();
        let mut out = std::io::stdout();
        let _ = write!(out, "\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
        let _ = out.flush();
        Ok(Self { active: true, saved_stty: saved })
    }
}

impl Drop for RawTerminal {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Some(saved) = &self.saved_stty {
            let _ = ProcessCommand::new("stty").arg(saved).status();
        } else {
            let _ = ProcessCommand::new("stty").args(["sane"]).status();
        }
        let mut out = std::io::stdout();
        let _ = write!(out, "\x1b[?25h\x1b[?1049l");
        let _ = out.flush();
    }
}

fn terminal_size() -> (usize, usize) {
    if let Ok(out) = ProcessCommand::new("stty").arg("size").output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            let mut parts = text.split_whitespace();
            if let (Some(rows), Some(cols)) = (parts.next(), parts.next()) {
                if let (Ok(r), Ok(c)) = (rows.parse::<usize>(), cols.parse::<usize>()) {
                    if r >= 8 && c >= 30 {
                        return (c, r);
                    }
                }
            }
        }
    }
    let cols = std::env::var("COLUMNS").ok().and_then(|s| s.parse().ok()).unwrap_or(100);
    let rows = std::env::var("LINES").ok().and_then(|s| s.parse().ok()).unwrap_or(32);
    (cols.max(40), rows.max(12))
}

fn wrap_line(line: &str, width: usize) -> Vec<String> {
    let width = width.max(8);
    if line.is_empty() {
        return vec![String::new()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut vis = 0usize;
    let mut in_ansi = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            cur.push(c);
            if chars.peek() == Some(&'[') {
                cur.push(chars.next().unwrap());
                for n in chars.by_ref() {
                    cur.push(n);
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
                in_ansi = false;
                continue;
            }
        }
        if c == '\n' {
            out.push(std::mem::take(&mut cur));
            vis = 0;
            continue;
        }
        if vis >= width {
            out.push(std::mem::take(&mut cur));
            vis = 0;
        }
        cur.push(c);
        if !in_ansi {
            vis += 1;
        }
    }
    if !cur.is_empty() || out.is_empty() {
        out.push(cur);
    }
    out
}

#[derive(Clone, Debug, Default)]
struct Entry {
    prompt: String,
    assistant: String,
    tools: Vec<TuiTool>,
    error: Option<String>,
}

struct App {
    mode: &'static str,
    provider: String,
    model: String,
    cwd: String,
    permission_mode: PermissionMode,
    session_id: Option<String>,
    run_id: Option<String>,
    running: bool,
    status: String,
    entries: Vec<Entry>,
    input: String,
    steer_input: bool,
    history: Vec<String>,
    history_index: Option<usize>,
    approval: Option<TuiApproval>,
    approval_index: usize,
    approval_options: Vec<&'static str>,
    scroll: usize,
    error: String,
    show_help: bool,
    should_quit: bool,
    local_engine: Option<AgentEngineState>,
    local_store: Option<AgentStoreState>,
    http: reqwest::blocking::Client,
    daemon_base: Option<String>,
    daemon_token: Option<String>,
}

impl App {
    fn new(opts: TuiOptions) -> Result<Self, String> {
        let cwd_raw = opts.cwd.clone().unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        let cwd = crate::harness::trust_repo_for_cli(&cwd_raw)?;
        let settings = crate::config::get_settings_for_repo(Some(std::path::Path::new(&cwd))).ok();
        let provider = opts.provider.clone().unwrap_or_else(|| "openai-api".into());
        let model = opts.model.clone().unwrap_or_else(|| {
            crate::providers::lookup_provider_config(&provider)
                .and_then(|p| p.model_hint)
                .unwrap_or_else(|| "gpt-5".into())
        });
        let mode_raw = opts
            .permission_mode
            .clone()
            .or_else(|| settings.as_ref().map(|s| s.default_permission_mode.clone()))
            .unwrap_or_else(|| "ask".into());
        let permission_mode = parse_permission_mode(&mode_raw).map_err(|e| e.message().to_string())?;
        if opts.url.is_some() && permission_mode == PermissionMode::Bypass {
            return Err("permission mode 'bypass' is not allowed when attaching to kova daemon".into());
        }
        let (local_engine, local_store, mode) = if opts.url.is_some() {
            (None, None, "daemon")
        } else {
            let store = AgentStoreState::init()?;
            let engine = AgentEngineState::default();
            (Some(engine), Some(store), "local")
        };
        let http = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("HTTP client init failed: {e}"))?;
        Ok(Self {
            mode,
            provider,
            model,
            cwd,
            permission_mode,
            session_id: opts.session.clone(),
            run_id: None,
            running: false,
            status: "ready".into(),
            entries: Vec::new(),
            input: String::new(),
            steer_input: false,
            history: Vec::new(),
            history_index: None,
            approval: None,
            approval_index: 0,
            approval_options: Vec::new(),
            scroll: 0,
            error: String::new(),
            show_help: false,
            should_quit: false,
            local_engine,
            local_store,
            http,
            daemon_base: opts.url.clone(),
            daemon_token: opts.token.clone(),
        })
    }

    fn start_prompt(&mut self, prompt: &str) -> Result<(), String> {
        if self.running {
            return Err("a run is already active (press Esc or use /cancel)".into());
        }
        let clean = prompt.trim();
        if clean.is_empty() {
            return Err("prompt is empty".into());
        }
        self.history.push(clean.to_string());
        self.history_index = None;
        self.entries.push(Entry {
            prompt: clean.to_string(),
            ..Default::default()
        });
        self.running = true;
        self.status = "starting".into();
        self.error.clear();
        self.approval = None;
        if self.mode == "local" {
            let engine = self.local_engine.as_ref().ok_or("local engine unavailable")?;
            let store = self.local_store.as_ref().ok_or("local store unavailable")?;
            let handle = start_engine_run_inner(
                engine,
                store,
                None,
                "cli".into(),
                self.provider.clone(),
                self.model.clone(),
                self.cwd.clone(),
                clean.to_string(),
                self.session_id.clone(),
                None,
                None,
                Some(self.permission_mode),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )?;
            self.run_id = Some(handle.run_id);
            self.session_id = Some(handle.session_id);
            Ok(())
        } else {
            let base = self.daemon_base.as_deref().ok_or("daemon URL missing")?;
            let token = self.daemon_token.as_deref().ok_or("daemon token missing")?;
            let mode_value = serde_json::to_value(self.permission_mode).map_err(|e| e.to_string())?;
            let payload = json!({
                "workspaceId": "cli",
                "provider": self.provider,
                "model": self.model,
                "repoCwd": self.cwd,
                "prompt": clean,
                "sessionId": self.session_id,
                "permissionMode": mode_value,
            });
            let body = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
            let resp = self
                .http
                .post(format!("{base}/v1/runs"))
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body)
                .send()
                .map_err(|e| format!("failed to reach daemon: {e}"))?;
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                self.running = false;
                return Err(format!("daemon returned HTTP {}: {}", status.as_u16(), text.trim()));
            }
            let val: Value = serde_json::from_str(&text).map_err(|e| format!("invalid daemon response: {e}"))?;
            self.run_id = val.get("runId").and_then(Value::as_str).map(ToString::to_string);
            if let Some(sid) = val.get("sessionId").and_then(Value::as_str) {
                self.session_id = Some(sid.to_string());
            }
            Ok(())
        }
    }

    fn poll_snapshot(&mut self) {
        if !self.running {
            return;
        }
        let Some(run_id) = self.run_id.as_deref() else { return };
        let result = if self.mode == "local" {
            match (self.local_engine.as_ref(), self.local_store.as_ref()) {
                (Some(engine), Some(_)) => poll_engine_run_inner(engine, run_id).map(|s| TuiSnapshot::from_engine(&s)),
                _ => Err("local engine unavailable".into()),
            }
        } else {
            let base = self.daemon_base.clone().unwrap_or_default();
            let token = self.daemon_token.clone().unwrap_or_default();
            self.http
                .get(format!("{base}/v1/runs/{run_id}"))
                .bearer_auth(token)
                .send()
                .map_err(|e| format!("daemon poll failed: {e}"))
                .and_then(|r| {
                    let status = r.status();
                    let text = r.text().unwrap_or_default();
                    if !status.is_success() {
                        Err(format!("daemon poll HTTP {}: {}", status.as_u16(), text.trim()))
                    } else {
                        serde_json::from_str::<TuiSnapshot>(&text).map_err(|e| format!("invalid snapshot: {e}"))
                    }
                })
        };
        match result {
            Ok(snap) => {
                self.status = snap.status.clone();
                self.approval = snap.pending_approval.clone();
                if let Some(approval) = &self.approval {
                    self.approval_options = if approval.allow_accept_edits {
                        vec!["allow_once", "allow_session", "deny"]
                    } else {
                        vec!["allow_once", "deny"]
                    };
                    if self.approval_index >= self.approval_options.len() {
                        self.approval_index = 0;
                    }
                } else {
                    self.approval_options.clear();
                    self.approval_index = 0;
                }
                if let Some(sid) = Some(snap.session_id.clone()).filter(|s| !s.is_empty()) {
                    self.session_id = Some(sid);
                }
                if let Some(entry) = self.entries.last_mut() {
                    entry.assistant = snap.text.clone();
                    entry.tools = snap.tool_calls.clone();
                    entry.error = snap.error.clone();
                }
                if snap.done {
                    self.running = false;
                    self.status = snap.status.clone();
                    if let Some(entry) = self.entries.last_mut() {
                        if entry.assistant.trim().is_empty() {
                            if let Some(err) = entry.error.clone() {
                                entry.assistant = format!("Run failed: {err}");
                            }
                        }
                    }
                }
            }
            Err(e) => {
                self.error = e;
                self.running = false;
                self.status = "error".into();
            }
        }
    }

    fn send_approval(&mut self, decision: &'static str) -> Result<(), String> {
        let Some(approval) = self.approval.clone() else {
            return Ok(());
        };
        let call_id = approval.call_id.clone();
        if self.mode == "local" {
            let engine = self.local_engine.as_ref().ok_or("local engine unavailable")?;
            let run_id = self.run_id.as_deref().ok_or("no active run")?;
            let dec = match decision {
                "allow_session" => ApprovalDecision::AcceptEdits,
                "deny" => ApprovalDecision::Deny,
                _ => ApprovalDecision::Approve,
            };
            approve_engine_run_inner(engine, run_id, &call_id, dec)?;
        } else {
            let base = self.daemon_base.as_deref().ok_or("daemon URL missing")?;
            let token = self.daemon_token.as_deref().ok_or("daemon token missing")?;
            let run_id = self.run_id.as_deref().ok_or("no active run")?;
            let dec = match decision {
                "allow_session" => "accept_edits",
                "deny" => "deny",
                _ => "approve",
            };
            let body = json!({"callId": call_id, "decision": dec}).to_string();
            let resp = self
                .http
                .post(format!("{base}/v1/runs/{run_id}/approve"))
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body)
                .send()
                .map_err(|e| format!("daemon approve failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("daemon approve HTTP {}", resp.status().as_u16()));
            }
        }
        self.approval = None;
        self.approval_index = 0;
        Ok(())
    }

    fn cancel_run(&mut self) -> Result<(), String> {
        if !self.running {
            return Ok(());
        }
        if self.mode == "local" {
            if let (Some(engine), Some(run_id)) = (self.local_engine.as_ref(), self.run_id.as_deref()) {
                cancel_engine_run_inner(engine, run_id)?;
            }
        } else {
            let base = self.daemon_base.as_deref().ok_or("daemon URL missing")?;
            let token = self.daemon_token.as_deref().ok_or("daemon token missing")?;
            let run_id = self.run_id.as_deref().ok_or("no active run")?;
            let resp = self
                .http
                .post(format!("{base}/v1/runs/{run_id}/cancel"))
                .bearer_auth(token)
                .send()
                .map_err(|e| format!("daemon cancel failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("daemon cancel HTTP {}", resp.status().as_u16()));
            }
        }
        self.running = false;
        self.status = "cancelled".into();
        Ok(())
    }

    fn steer(&mut self, message: &str) -> Result<(), String> {
        let clean = message.trim();
        if clean.is_empty() {
            return Err("steer message is empty".into());
        }
        if !self.running {
            self.input = clean.to_string();
            return Ok(());
        }
        if self.mode == "local" {
            let engine = self.local_engine.as_ref().ok_or("local engine unavailable")?;
            let run_id = self.run_id.as_deref().ok_or("no active run")?;
            steer_engine_run_inner(engine, run_id, clean)?;
        } else {
            let base = self.daemon_base.as_deref().ok_or("daemon URL missing")?;
            let token = self.daemon_token.as_deref().ok_or("daemon token missing")?;
            let run_id = self.run_id.as_deref().ok_or("no active run")?;
            let body = json!({"message": clean}).to_string();
            let resp = self
                .http
                .post(format!("{base}/v1/runs/{run_id}/steer"))
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body)
                .send()
                .map_err(|e| format!("daemon steer failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("daemon steer HTTP {}", resp.status().as_u16()));
            }
        }
        if let Some(entry) = self.entries.last_mut() {
            entry.prompt.push_str(&format!("\n↳ steer: {clean}"));
        }
        Ok(())
    }

    fn reset_session(&mut self) {
        if self.running {
            let _ = self.cancel_run();
        }
        self.session_id = None;
        self.run_id = None;
        self.entries.clear();
        self.approval = None;
        self.scroll = 0;
        self.status = "ready".into();
        self.error.clear();
    }

    fn run_slash_command(&mut self, raw: &str) -> bool {
        let trimmed = raw.trim();
        if !trimmed.starts_with('/') {
            return false;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let cmd = parts.next().unwrap_or("").to_ascii_lowercase();
        let args = parts.next().unwrap_or("").trim();
        match cmd.as_str() {
            "/help" => self.show_help = true,
            "/quit" | "/exit" => self.should_quit = true,
            "/new" => self.reset_session(),
            "/clear" => {
                self.entries.clear();
                self.scroll = 0;
            }
            "/cancel" => {
                if let Err(e) = self.cancel_run() {
                    self.error = e;
                }
            }
            "/steer" => {
                if let Err(e) = self.steer(args) {
                    self.error = e;
                }
            }
            "/model" => {
                if args.is_empty() {
                    self.error = format!("current model: {}", self.model);
                } else {
                    self.model = args.to_string();
                    self.status = format!("model → {}", self.model);
                }
            }
            "/mode" => {
                match parse_permission_mode(args) {
                    Ok(m) => {
                        if self.mode == "daemon" && m == PermissionMode::Bypass {
                            self.error = "bypass is not allowed over daemon".into();
                        } else {
                            self.permission_mode = m;
                            self.status = format!("mode → {args}");
                        }
                    }
                    Err(e) => self.error = e.message().to_string(),
                }
            }
            other => self.error = format!("unknown slash command '{other}' (try /help)"),
        }
        true
    }

    fn handle_key(&mut self, key: Key) -> Result<(), String> {
        if key == Key::CtrlC {
            if self.running {
                let _ = self.cancel_run();
            }
            self.should_quit = true;
            return Ok(());
        }
        if self.show_help {
            self.show_help = false;
            return Ok(());
        }
        if let Some(approval) = self.approval.clone() {
            match key {
                Key::Char('y') | Key::Char('Y') => {
                    self.send_approval("allow_once")?;
                    return Ok(());
                }
                Key::Char('a') | Key::Char('A') => {
                    if approval.allow_accept_edits {
                        self.send_approval("allow_session")?;
                        return Ok(());
                    }
                }
                Key::Char('n') | Key::Char('N') => {
                    self.send_approval("deny")?;
                    return Ok(());
                }
                Key::Left => {
                    self.approval_index = self.approval_index.saturating_sub(1);
                    return Ok(());
                }
                Key::Right => {
                    if self.approval_index + 1 < self.approval_options.len() {
                        self.approval_index += 1;
                    }
                    return Ok(());
                }
                Key::Enter => {
                    let decision = self
                        .approval_options
                        .get(self.approval_index)
                        .copied()
                        .unwrap_or("deny");
                    self.send_approval(decision)?;
                    return Ok(());
                }
                Key::Esc => {
                    self.send_approval("deny")?;
                    return Ok(());
                }
                _ => {}
            }
        }
        match key {
            Key::Char(c) => {
                self.input.push(c);
                self.history_index = None;
            }
            Key::Backspace => {
                self.input.pop();
            }
            Key::Enter => {
                let text = std::mem::take(&mut self.input);
                if text.trim().is_empty() {
                    return Ok(());
                }
                if self.run_slash_command(&text) {
                    return Ok(());
                }
                if self.steer_input && self.running {
                    self.steer(&text)?;
                } else {
                    self.start_prompt(&text)?;
                }
            }
            Key::Tab => {
                self.steer_input = !self.steer_input;
            }
            Key::Esc => {
                if self.running {
                    self.cancel_run()?;
                } else {
                    self.input.clear();
                }
            }
            Key::Up => {
                if !self.history.is_empty() {
                    let next = match self.history_index {
                        None => self.history.len() - 1,
                        Some(i) => i.saturating_sub(1),
                    };
                    self.history_index = Some(next);
                    self.input = self.history[next].clone();
                }
            }
            Key::Down => {
                if let Some(i) = self.history_index {
                    if i + 1 < self.history.len() {
                        self.history_index = Some(i + 1);
                        self.input = self.history[i + 1].clone();
                    } else {
                        self.history_index = None;
                        self.input.clear();
                    }
                }
            }
            Key::PageUp => self.scroll = self.scroll.saturating_add(8),
            Key::PageDown => self.scroll = self.scroll.saturating_sub(8),
            _ => {}
        }
        Ok(())
    }

    fn transcript_lines(&self, width: usize) -> Vec<String> {
        let mut lines = Vec::new();
        if self.entries.is_empty() {
            lines.push("\x1b[2mKOVA TUI — type a prompt or /help. Tool approvals appear here as interactive cards.\x1b[0m".into());
            lines.push(String::new());
        }
        for entry in &self.entries {
            for l in wrap_line(&format!("\x1b[1;34m❯ {}\x1b[0m", entry.prompt.replace('\n', " ")), width) {
                lines.push(l);
            }
            if !entry.assistant.is_empty() {
                for l in render_markdown_ansi(&entry.assistant) {
                    for w in wrap_line(&l, width) {
                        lines.push(w);
                    }
                }
            } else if !entry.error.is_none() {
                if let Some(err) = &entry.error {
                    lines.push(format!("\x1b[31m{err}\x1b[0m"));
                }
            }
            for tool in &entry.tools {
                let color = if tool.running {
                    "\x1b[34m"
                } else if tool.ok {
                    "\x1b[32m"
                } else {
                    "\x1b[31m"
                };
                let name = if tool.name.is_empty() { "tool" } else { &tool.name };
                let status = if tool.running { "…" } else if tool.ok { "✓" } else { "✗" };
                lines.push(format!("{color}{status} [{name}]\x1b[0m {}", tool.summary));
                if let Some(change) = &tool.change {
                    if !change.diff.trim().is_empty() {
                        lines.push(format!(
                            "\x1b[2m--- {} (+{} / -{}) ---\x1b[0m",
                            change.path, change.added, change.removed
                        ));
                        for d in render_diff_ansi(&change.diff).into_iter().take(80) {
                            for w in wrap_line(&d, width) {
                                lines.push(format!("  {w}"));
                            }
                        }
                    }
                }
            }
            lines.push(String::new());
        }
        lines
    }

    fn render(&self, width: usize, height: usize) -> String {
        let mut out = String::new();
        out.push_str("\x1b[H\x1b[2J");
        let header = format!(
            "\x1b[1;36m KOVA TUI \x1b[0m {} · {} · {} · mode={} · session={} · {}",
            self.mode,
            self.provider,
            self.model,
            permission_mode_str(self.permission_mode),
            self.session_id.as_deref().unwrap_or("new"),
            if self.running { format!("● {}", self.status) } else { self.status.clone() }
        );
        out.push_str(&format!("{}\r\n", header.chars().take(width).collect::<String>()));
        let footer_rows = if self.approval.is_some() { 7 } else if self.show_help { 4 } else { 5 };
        let body_rows = height.saturating_sub(footer_rows + 2).max(3);
        let mut lines = self.transcript_lines(width.saturating_sub(2).max(20));
        let max_scroll = lines.len().saturating_sub(body_rows);
        let scroll = self.scroll.min(max_scroll);
        if lines.len() > body_rows {
            let start = lines.len() - body_rows - scroll;
            lines = lines[start..start + body_rows].to_vec();
        } else {
            while lines.len() < body_rows {
                lines.push(String::new());
            }
        }
        for line in lines {
            out.push_str(&format!("{line}\x1b[K\r\n"));
        }
        if self.show_help {
            out.push_str("\x1b[2mHelp: Enter send · Tab steer focus · Esc cancel · Ctrl+C quit · PgUp/PgDn scroll\x1b[0m\r\n");
            out.push_str("\x1b[2mSlash: /help /new /clear /cancel /steer <text> /model <id> /mode <mode> /quit\x1b[0m\r\n");
        }
        if let Some(approval) = &self.approval {
            out.push_str(&format!(
                "\x1b[43;30m APPROVAL REQUIRED \x1b[0m \x1b[1m{}\x1b[0m — {}\r\n",
                approval.tool_name, approval.summary
            ));
            if !approval.args_preview.is_empty() {
                out.push_str(&format!("\x1b[2m{}\x1b[0m\r\n", approval.args_preview.chars().take(width).collect::<String>()));
            }
            let mut opts = Vec::new();
            for (idx, opt) in self.approval_options.iter().enumerate() {
                let label = match *opt {
                    "allow_once" => "Allow once (y)",
                    "allow_session" => "Allow edits (a)",
                    "deny" => "Deny (n)",
                    other => other,
                };
                if idx == self.approval_index {
                    opts.push(format!("\x1b[7m> {label}\x1b[0m"));
                } else {
                    opts.push(format!("  {label}"));
                }
            }
            out.push_str(&format!("{}\r\n", opts.join("  ")));
        }
        if self.steer_input {
            out.push_str(&format!(
                "\x1b[33msteer> \x1b[0m{} \x1b[5m▌\x1b[0m\x1b[K\r\n",
                self.input
            ));
        } else {
            out.push_str(&format!(
                "\x1b[1;32mprompt> \x1b[0m{} \x1b[5m▌\x1b[0m\x1b[K\r\n",
                self.input
            ));
        }
        if !self.error.is_empty() {
            out.push_str(&format!("\x1b[31m{}\x1b[0m\x1b[K\r\n", self.error));
        } else {
            out.push_str("\x1b[2mEnter send · Tab steer · Esc cancel · PgUp/PgDn scroll · /help · Ctrl+C quit\x1b[0m\r\n");
        }
        out
    }
}

fn permission_mode_str(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Plan => "plan",
        PermissionMode::Manual => "manual",
        PermissionMode::Ask => "ask",
        PermissionMode::AcceptEdits => "accept_edits",
        PermissionMode::Bypass => "bypass",
    }
}

fn draw(app: &App) -> Result<(), String> {
    let (w, h) = terminal_size();
    let frame = app.render(w, h);
    let mut out = std::io::stdout();
    out.write_all(frame.as_bytes()).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

fn run_interactive(mut app: App) -> i32 {
    let _raw = match RawTerminal::enter() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin();
        let mut buf = [0u8; 64];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    if draw(&app).is_err() {
        return EXIT_RUNTIME_ERROR;
    }
    let mut last_poll = Instant::now();
    loop {
        if app.should_quit {
            return if app.status == "cancelled" { EXIT_CANCELLED } else { EXIT_OK };
        }
        if last_poll.elapsed() >= Duration::from_millis(80) {
            app.poll_snapshot();
            last_poll = Instant::now();
            if draw(&app).is_err() {
                return EXIT_RUNTIME_ERROR;
            }
        }
        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(bytes) => {
                // Accumulate rapid escape sequences / multi-byte key presses.
                let mut data = bytes;
                while let Ok(more) = rx.try_recv() {
                    data.extend_from_slice(&more);
                    if data.len() > 256 {
                        break;
                    }
                }
                // If ESC starts an escape sequence, wait briefly for the rest.
                if data == [0x1b] {
                    if let Ok(more) = rx.recv_timeout(Duration::from_millis(25)) {
                        data.extend_from_slice(&more);
                    }
                }
                for key in parse_keys(&data) {
                    if let Err(e) = app.handle_key(key) {
                        app.error = e;
                    }
                    if app.should_quit {
                        break;
                    }
                }
                app.poll_snapshot();
                last_poll = Instant::now();
                if draw(&app).is_err() {
                    return EXIT_RUNTIME_ERROR;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    EXIT_OK
}

fn run_once(mut app: App, prompt: &str) -> i32 {
    if let Err(e) = app.start_prompt(prompt) {
        eprintln!("error: {e}");
        return EXIT_RUNTIME_ERROR;
    }
    let mut last_text_len = 0usize;
    loop {
        app.poll_snapshot();
        if app.approval.is_some() {
            let _ = app.send_approval("deny");
        }
        if let Some(entry) = app.entries.last() {
            if entry.assistant.len() > last_text_len {
                print!("{}", &entry.assistant[last_text_len..]);
                let _ = std::io::stdout().flush();
                last_text_len = entry.assistant.len();
            }
            if let Some(err) = &entry.error {
                eprintln!("error: {err}");
            }
        }
        if !app.running {
            println!();
            return if app.status == "completed" || app.status == "limited" {
                EXIT_OK
            } else if app.status == "cancelled" {
                EXIT_CANCELLED
            } else {
                EXIT_RUNTIME_ERROR
            };
        }
        std::thread::sleep(Duration::from_millis(60));
    }
}

pub fn run_tui_command(args: &[String]) -> i32 {
    let opts = match parse_tui_args(args) {
        Ok(o) => o,
        Err(e) => {
            if e.message() == TUI_USAGE {
                println!("{TUI_USAGE}");
                return EXIT_OK;
            }
            eprintln!("error: {}", e.message());
            eprintln!("\n{TUI_USAGE}");
            return EXIT_USAGE;
        }
    };
    let app = match App::new(opts.clone()) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_RUNTIME_ERROR;
        }
    };
    if let Some(prompt) = opts.once.clone() {
        return run_once(app, &prompt);
    }
    run_interactive(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_tui_options_and_validates_flags() {
        let opts = parse_tui_args(&strings(&[
            "--cwd",
            "/tmp/repo",
            "--provider",
            "openai-api",
            "--model=gpt-5",
            "--permission-mode",
            "accept-edits",
            "--session",
            "esess_1",
            "--once",
            "hello",
        ]))
        .unwrap();
        assert_eq!(opts.cwd, Some(PathBuf::from("/tmp/repo")));
        assert_eq!(opts.provider.as_deref(), Some("openai-api"));
        assert_eq!(opts.model.as_deref(), Some("gpt-5"));
        assert_eq!(opts.permission_mode.as_deref(), Some("accept_edits"));
        assert_eq!(opts.session.as_deref(), Some("esess_1"));
        assert_eq!(opts.once.as_deref(), Some("hello"));
        assert!(opts.url.is_none());

        let daemon = parse_tui_args(&strings(&["--daemon", "--token", "tok"])).unwrap();
        assert_eq!(daemon.url.as_deref(), Some(DEFAULT_DAEMON_URL));
        assert_eq!(daemon.token.as_deref(), Some("tok"));

        assert!(parse_tui_args(&strings(&["--unknown"])).is_err());
        assert!(parse_tui_args(&strings(&["--url", "http://example.com", "--token", "t"])).is_err());
        assert!(parse_tui_args(&strings(&["--url", "http://127.0.0.1:48120"])).is_err());
        assert!(parse_tui_args(&strings(&["--permission-mode", "yolo"])).is_err());
        assert!(parse_tui_args(&strings(&["positional"])).is_err());
        assert_eq!(
            parse_tui_args(&strings(&["--help"])).unwrap_err().message(),
            TUI_USAGE
        );
    }

    #[test]
    fn renders_markdown_diffs_and_strips_ansi() {
        let md = render_markdown_ansi("# Title\n- item\n```rust\nfn main() {}\n```\nuse `read_file`");
        let joined = md.join("\n");
        let plain = strip_ansi(&joined);
        assert!(plain.contains("Title"));
        assert!(plain.contains("• item"));
        assert!(plain.contains("fn main()"));
        assert!(plain.contains("use read_file"));
        assert!(joined.contains("\x1b["));
        assert!(joined.contains("\x1b[36m"));

        let diff = render_diff_ansi("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new");
        let plain = strip_ansi(&diff.join("\n"));
        assert!(plain.contains("-old") && plain.contains("+new"));
        assert!(diff[3].contains("\x1b[31m"));
        assert!(diff[4].contains("\x1b[32m"));
    }

    #[test]
    fn parses_key_sequences_and_wraps_long_lines() {
        let keys = parse_keys(b"ab\x1b[A\x1b[B\x1b[C\x1b[D\x1b[5~\x1b[6~\r\x7f\t\x03");
        assert_eq!(
            keys,
            vec![
                Key::Char('a'),
                Key::Char('b'),
                Key::Up,
                Key::Down,
                Key::Right,
                Key::Left,
                Key::PageUp,
                Key::PageDown,
                Key::Enter,
                Key::Backspace,
                Key::Tab,
                Key::CtrlC,
            ]
        );
        let wrapped = wrap_line("abcdefghijklmnopq", 8);
        assert_eq!(wrapped.len(), 3);
        assert_eq!(strip_ansi(&wrapped.join("")), "abcdefghijklmnopq");
    }

    #[test]
    fn slash_commands_and_approval_state_work() {
        let opts = TuiOptions {
            once: Some("x".into()),
            ..Default::default()
        };
        let mut app = App::new(opts).unwrap();
        assert!(app.run_slash_command("/help"));
        assert!(app.show_help);
        app.show_help = false;
        assert!(app.run_slash_command("/mode plan"));
        assert_eq!(app.permission_mode, PermissionMode::Plan);
        assert!(app.run_slash_command("/model gpt-5-mini"));
        assert_eq!(app.model, "gpt-5-mini");
        assert!(app.run_slash_command("/unknown"));
        assert!(app.error.contains("unknown slash command"));
        app.error.clear();
        app.entries.push(Entry {
            prompt: "hi".into(),
            assistant: "**hello**".into(),
            ..Default::default()
        });
        let frame = app.render(100, 30);
        let plain = strip_ansi(&frame);
        assert!(plain.contains("KOVA TUI"));
        assert!(plain.contains("prompt>"));
        assert!(plain.contains("hello"));
        assert!(plain.contains("local"));
        app.reset_session();
        assert!(app.entries.is_empty());
        assert!(app.session_id.is_none());
    }
}
