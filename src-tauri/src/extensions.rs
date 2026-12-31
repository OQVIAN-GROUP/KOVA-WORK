//! In-app MCP Client Registry and Plugins/Skills Manager (Issue #261).
//!
//! Security invariants:
//! - Stores Vault secret key *references* only; raw API keys/tokens are rejected
//!   in `secretName`, URLs, and redacted in manifest previews.
//! - `stdio` MCP commands allow binary names only (no paths, whitespace, or shell
//!   metacharacters); spawned via `Command::new` directly without a shell.
//! - Remote MCP URLs require `https://`; plain `http://` is restricted strictly
//!   to loopback hosts (`localhost`, `127.0.0.1`, `::1`).
//! - Local plugin/skill bundles are canonicalized and checked so manifest reads
//!   (`plugin.json` / `SKILL.md`) cannot escape the bundle root via `..` or
//!   symlinks. Zero install scripts are executed.

use crate::providers::validate_base_url;
use crate::secrets::read_secret_internal;
use crate::util::{hive_root, no_window, read_json_capped, write_json_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Emitter, State};

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Registers the Tauri app handle so MCP session notifications can be emitted
/// to active UI/session listeners (Issue #458).
pub fn init_app_handle(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

const MAX_STORE_BYTES: u64 = 256 * 1024;
const MAX_MANIFEST_BYTES: u64 = 512 * 1024;
const MAX_MCP_LINE_BYTES: usize = 8 * 1024 * 1024;
const MAX_MCP_CHANNEL_CAP: usize = 16;
const MAX_SERVERS: usize = 64;
const MAX_BUNDLES: usize = 128;
const MAX_NAME_CHARS: usize = 80;
const MAX_DESC_CHARS: usize = 500;
const MAX_COMMAND_CHARS: usize = 256;
const MAX_ARGS: usize = 32;
const MAX_ARG_CHARS: usize = 512;
const MAX_URL_CHARS: usize = 2048;
const MAX_SECRET_NAME_CHARS: usize = 96;
const MAX_BUNDLE_PATH_CHARS: usize = 1024;
const MAX_TOOLS: usize = 200;
const MAX_TOOL_NAME_CHARS: usize = 96;
const MAX_TOOL_DESC_CHARS: usize = 500;
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(120);
const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

const BLOCKED_MCP_ENV_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "PATH",
    "NODE_OPTIONS",
    "BASH_ENV",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "NODE_EXTRA_CA_CERTS",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "SSL_CERT_DIR",
    "CARGO_BUILD_RUSTC_WRAPPER",
    "PATHEXT",
    "COMSPEC",
];

fn is_blocked_mcp_env_key(key: &str) -> bool {
    let trimmed = key.trim();
    BLOCKED_MCP_ENV_KEYS
        .iter()
        .any(|blocked| blocked.eq_ignore_ascii_case(trimmed))
}

fn list_changed_kind(method: &str) -> Option<&'static str> {
    match method {
        "notifications/tools/list_changed" => Some("tools"),
        "notifications/resources/list_changed" => Some("resources"),
        "notifications/prompts/list_changed" => Some("prompts"),
        _ => None,
    }
}

fn handle_mcp_notification(server_id: &str, method: &str) {
    let Some(kind) = list_changed_kind(method) else {
        return;
    };
    invalidate_mcp_discovery_cache(server_id);
    crate::events::publish(
        "mcp.list_changed",
        "mcp",
        json!({ "serverId": server_id, "kind": kind, "method": method }),
    );
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit(
            "mcp:list-changed",
            json!({ "serverId": server_id, "kind": kind }),
        );
    }
}

struct CachedDiscovery {
    tools: Vec<McpToolMeta>,
    fetched_at: Instant,
}

const MCP_DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(30);

static MCP_DISCOVERY_CACHE: OnceLock<Mutex<HashMap<String, CachedDiscovery>>> = OnceLock::new();

fn mcp_discovery_cache() -> &'static Mutex<HashMap<String, CachedDiscovery>> {
    MCP_DISCOVERY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn invalidate_mcp_discovery_cache(server_id: &str) {
    if let Ok(mut cache) = mcp_discovery_cache().lock() {
        cache.remove(server_id);
    }
}

pub(crate) fn invalidate_all_mcp_discovery_cache() {
    if let Ok(mut cache) = mcp_discovery_cache().lock() {
        cache.clear();
    }
}

fn cached_discovered_tools(server_id: &str) -> Option<Vec<McpToolMeta>> {
    let mut cache = mcp_discovery_cache().lock().ok()?;
    if let Some(entry) = cache.get(server_id) {
        if entry.fetched_at.elapsed() <= MCP_DISCOVERY_CACHE_TTL {
            return Some(entry.tools.clone());
        }
        cache.remove(server_id);
    }
    None
}

fn cache_discovered_tools(server_id: &str, tools: Vec<McpToolMeta>) {
    if let Ok(mut cache) = mcp_discovery_cache().lock() {
        cache.insert(
            server_id.to_string(),
            CachedDiscovery {
                tools,
                fetched_at: Instant::now(),
            },
        );
    }
}

fn parse_sse_or_json_rpc(
    server_id: &str,
    content_type: &str,
    body: &str,
    target_id: i64,
) -> Result<Value, String> {
    let trimmed = body.trim();
    let is_sse = content_type.to_ascii_lowercase().contains("text/event-stream")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("event:");

    if is_sse {
        let mut data_lines: Vec<&str> = Vec::new();
        let mut matched: Option<Value> = None;

        let flush_event = |lines: &mut Vec<&str>, matched: &mut Option<Value>| {
            if lines.is_empty() {
                return;
            }
            let payload = lines.join("\n");
            lines.clear();
            let Ok(val) = serde_json::from_str::<Value>(payload.trim()) else {
                return;
            };
            if let Some(method) = val.get("method").and_then(Value::as_str) {
                handle_mcp_notification(server_id, method);
            }
            if val.get("id").and_then(Value::as_i64) == Some(target_id) {
                *matched = Some(val);
            }
        };

        for line in body.lines() {
            let line = line.trim_end_matches('\r');
            if line.is_empty() {
                flush_event(&mut data_lines, &mut matched);
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start());
            }
        }
        flush_event(&mut data_lines, &mut matched);

        return matched.ok_or_else(|| {
            format!("MCP SSE stream from '{server_id}' did not contain response id {target_id}")
        });
    }

    let val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("Invalid MCP JSON: {e}"))?;
    if let Some(method) = val.get("method").and_then(Value::as_str) {
        handle_mcp_notification(server_id, method);
    }
    Ok(val)
}

const RAW_SECRET_MARKERS: &[&str] = &[
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "github_pat_",
    "glpat-",
    "nvapi-",
    "xox",
    "aiza",
    "akia",
    "sk-live-",
    "sk_live_",
    "sk_test_",
    "pypi-",
    "-----begin",
];

const SENSITIVE_KEY_SUBSTRINGS: &[&str] = &[
    "token",
    "secret",
    "password",
    "apikey",
    "api_key",
    "authorization",
    "credential",
    "privatekey",
    "private_key",
];

#[derive(Default)]
pub struct ExtensionsLock(Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    Stdio,
    Https,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolMeta {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_schema: Option<Value>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BundleKind {
    Plugin,
    Skill,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginBundle {
    pub id: String,
    pub name: String,
    pub kind: BundleKind,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub path: String,
    pub manifest_file: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInspection {
    pub id: String,
    pub kind: BundleKind,
    pub manifest_file: String,
    pub manifest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct ExtensionsStore {
    #[serde(default)]
    servers: Vec<McpServer>,
    #[serde(default)]
    bundles: Vec<PluginBundle>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct RemoveResult {
    pub removed: bool,
}

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '\u{0080}'..='\u{009f}'
                    | '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{feff}'
            )
    })
}

fn sanitize_single_line(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| {
            if c.is_control()
                || matches!(
                    c,
                    '\u{200b}'..='\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2060}'..='\u{206f}'
                        | '\u{feff}'
                )
            {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

pub fn looks_like_raw_secret(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let compact: String = lower
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{feff}'))
        .collect();
    if lower.contains("bearer ") || lower.contains("bearer\t") {
        return true;
    }
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(2) {
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_ok && bytes[i] == b's' && bytes[i + 1] == b'k' && matches!(bytes[i + 2], b'-' | b'_')
        {
            return true;
        }
    }
    RAW_SECRET_MARKERS.iter().any(|m| compact.contains(m))
}

pub fn validate_extension_id(raw: &str, label: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err(format!("{label} must be 1-64 characters"));
    }
    let mut bytes = id.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric() {
        return Err(format!("{label} must start with a letter or number"));
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) {
        return Err(format!(
            "{label} may only contain letters, numbers, '.', '_', and '-'"
        ));
    }
    Ok(id.to_string())
}

fn validate_text(raw: &str, label: &str, max_chars: usize) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("Enter {label}"));
    }
    if trimmed.chars().count() > max_chars {
        return Err(format!("{label} must be {max_chars} characters or fewer"));
    }
    if has_control_chars(trimmed) {
        return Err(format!("{label} must not contain control characters"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_mcp_command(raw: &str) -> Result<String, String> {
    let cmd = validate_text(raw, "a command binary name or path", MAX_COMMAND_CHARS)?;
    if cmd.contains("..") {
        return Err("Command path must not contain '..' traversal".into());
    }
    let first = cmd.bytes().next().unwrap_or(0);
    let valid_first = first.is_ascii_alphanumeric()
        || first == b'/'
        || first == b'.'
        || (cfg!(windows) && first == b'\\');
    if !valid_first
        || !cmd.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'.' | b'_' | b'+' | b'-' | b'/')
                || (cfg!(windows) && matches!(b, b'\\' | b':'))
        })
    {
        return Err(
            "Command must be a binary name or safe path (no whitespace, '..', or shell characters)".into(),
        );
    }
    Ok(cmd)
}

pub fn validate_mcp_args(args: Vec<String>) -> Result<Vec<String>, String> {
    if args.len() > MAX_ARGS {
        return Err(format!("Use {MAX_ARGS} arguments or fewer"));
    }
    for arg in &args {
        if arg.chars().count() > MAX_ARG_CHARS {
            return Err(format!(
                "Each argument must be {MAX_ARG_CHARS} characters or fewer"
            ));
        }
        if has_control_chars(arg) {
            return Err("Arguments must not contain control characters".into());
        }
    }
    Ok(args)
}

pub fn validate_mcp_url(raw: &str) -> Result<String, String> {
    let trimmed = validate_text(raw, "a server URL", MAX_URL_CHARS)?;
    if trimmed.chars().any(char::is_whitespace) {
        return Err("Server URL must not contain spaces".into());
    }
    if looks_like_raw_secret(&trimmed) {
        return Err(
            "Do not put raw API keys or tokens in the server URL; reference a Vault key instead"
                .into(),
        );
    }
    validate_base_url(&trimmed)
}

pub fn validate_secret_name(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(s) = raw else { return Ok(None) };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_SECRET_NAME_CHARS {
        return Err(format!(
            "Secret reference must be {MAX_SECRET_NAME_CHARS} characters or fewer"
        ));
    }
    let mut bytes = trimmed.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric()
        || !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Secret reference must be a Vault key name (letters, numbers, ., _, -)".into());
    }
    if looks_like_raw_secret(trimmed) {
        return Err(
            "Do not paste a raw API key or token; save it in Vault and reference the key name"
                .into(),
        );
    }
    if !trimmed.contains('_') && !trimmed.contains('.') {
        return Err("Vault key names must contain '_' or '.' (e.g. mcp_github_token)".into());
    }
    Ok(Some(trimmed.to_string()))
}

fn store_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("extensions.json"))
}

pub(crate) fn format_session_context_from_store(
    servers: &[McpServer],
    bundles: &[PluginBundle],
    max_bytes: usize,
) -> Option<String> {
    if max_bytes == 0 {
        return None;
    }
    let active_servers: Vec<&McpServer> = servers.iter().filter(|s| s.enabled).collect();
    let active_bundles: Vec<&PluginBundle> = bundles.iter().filter(|b| b.enabled).collect();
    if active_servers.is_empty() && active_bundles.is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    lines.push("[Active KOVA extensions]".to_string());
    if !active_servers.is_empty() {
        lines.push("MCP servers:".to_string());
        for s in active_servers {
            let transport = match s.transport {
                McpTransport::Stdio => "stdio",
                McpTransport::Https => "https",
            };
            let safe_name = if looks_like_raw_secret(&s.name) {
                "[REDACTED]".to_string()
            } else {
                sanitize_single_line(&s.name, 64)
            };
            // Intentionally omits args, URLs, and secret_name references.
            lines.push(format!("- {} ({}, {})", s.id, safe_name, transport));
        }
    }
    if !active_bundles.is_empty() {
        lines.push("Plugins & skills:".to_string());
        for b in active_bundles {
            let kind = match b.kind {
                BundleKind::Plugin => "plugin",
                BundleKind::Skill => "skill",
            };
            let safe_name = if looks_like_raw_secret(&b.name) {
                "[REDACTED]".to_string()
            } else {
                sanitize_single_line(&b.name, 64)
            };
            let ver = b
                .version
                .as_deref()
                .map(|v| format!(" v{}", sanitize_single_line(v, 24)))
                .unwrap_or_default();
            let desc = if b.description.is_empty() {
                String::new()
            } else if looks_like_raw_secret(&b.description) {
                " — [REDACTED]".to_string()
            } else {
                format!(" — {}", sanitize_single_line(&b.description, 120))
            };
            if b.kind == BundleKind::Skill {
                let skill_file = Path::new(&b.path).join(&b.manifest_file);
                lines.push(format!(
                    "- {} ({}{}): {}{} [path: {}]",
                    b.id,
                    kind,
                    ver,
                    safe_name,
                    desc,
                    sanitize_single_line(&skill_file.to_string_lossy(), 200)
                ));
            } else {
                lines.push(format!("- {} ({}{}): {}{}", b.id, kind, ver, safe_name, desc));
            }
        }
    }
    let joined = lines.join("\n");
    if joined.len() <= max_bytes {
        return Some(joined);
    }
    let mut cut = max_bytes;
    while cut > 0 && !joined.is_char_boundary(cut) {
        cut -= 1;
    }
    Some(joined[..cut].to_string())
}

/// Builds a bounded, redacted summary of enabled MCP servers, plugins, and skills
/// for binding into active Kova Work prompts.
pub(crate) fn build_session_extensions_context(max_bytes: usize) -> Option<String> {
    let path = store_path().ok()?;
    let store = read_store_at(&path).ok()?;
    format_session_context_from_store(&store.servers, &store.bundles, max_bytes)
}

fn read_store_at(path: &Path) -> Result<ExtensionsStore, String> {
    let val = read_json_capped(path, MAX_STORE_BYTES, json!({ "servers": [], "bundles": [] }))?;
    serde_json::from_value(val).map_err(|e| format!("Invalid extensions store: {e}"))
}

fn write_store_at(path: &Path, store: &ExtensionsStore) -> Result<(), String> {
    let val = serde_json::to_value(store).map_err(|e| format!("Serialize error: {e}"))?;
    write_json_atomic(path, &val, MAX_STORE_BYTES)
}

fn redact_value(key: &str, value: Value) -> Value {
    let lower_key = key.to_ascii_lowercase();
    if SENSITIVE_KEY_SUBSTRINGS
        .iter()
        .any(|sub| lower_key.contains(sub))
    {
        return Value::String("[REDACTED]".into());
    }
    match value {
        Value::String(s) if looks_like_raw_secret(&s) => Value::String("[REDACTED]".into()),
        Value::Array(arr) => Value::Array(arr.into_iter().map(|v| redact_value("", v)).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                let redacted = redact_value(&k, v);
                out.insert(k, redacted);
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn slug_from_text(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "extension".into()
    } else {
        out
    }
}

fn parse_skill_frontmatter(md: &str) -> (String, String, Option<String>) {
    let mut name = String::new();
    let mut desc = String::new();
    let mut version = None;
    let body = md.trim_start();
    if let Some(rest) = body.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            for line in rest[..end].lines() {
                let trimmed = line.trim();
                if let Some((k, v)) = trimmed.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim().trim_matches('"').trim_matches('\'');
                    match key.as_str() {
                        "name" if !val.is_empty() => name = sanitize_single_line(val, MAX_NAME_CHARS),
                        "description" if !val.is_empty() => {
                            desc = sanitize_single_line(val, MAX_DESC_CHARS)
                        }
                        "version" if !val.is_empty() => {
                            version = Some(sanitize_single_line(val, 64))
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if name.is_empty() {
        for line in md.lines() {
            if let Some(h) = line.trim().strip_prefix("# ") {
                name = sanitize_single_line(h, MAX_NAME_CHARS);
                break;
            }
        }
    }
    (name, desc, version)
}

fn read_bounded_file(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("Failed opening manifest: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed stating manifest: {e}"))?;
    if !meta.is_file() {
        return Err("Manifest must be a regular file".into());
    }
    let mut buf = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading manifest: {e}"))?;
    if buf.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("Manifest exceeds 128 KB size limit".into());
    }
    String::from_utf8(buf).map_err(|_| "Manifest must be valid UTF-8".into())
}

/// Canonicalizes a local bundle path and validates that `plugin.json` or `SKILL.md`
/// resolves strictly inside the bundle directory (blocking `..` and symlink escapes).
pub fn inspect_bundle_path(raw: &str) -> Result<(PluginBundle, PluginInspection), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_BUNDLE_PATH_CHARS {
        return Err("Enter a valid local bundle path (1-1024 chars)".into());
    }
    if has_control_chars(trimmed) {
        return Err("Bundle path must not contain control characters".into());
    }
    let candidate = Path::new(trimmed);
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Parent-directory traversal ('..') is not allowed in bundle paths".into());
    }
    let canonical_dir = fs::canonicalize(candidate)
        .map_err(|e| format!("Bundle directory not accessible: {e}"))?;
    if !canonical_dir.is_dir() {
        return Err("Bundle path must point to a directory".into());
    }

    let plugin_path = canonical_dir.join("plugin.json");
    let skill_path = canonical_dir.join("SKILL.md");
    let (kind, manifest_name, raw_manifest_path) = if plugin_path.exists() {
        (BundleKind::Plugin, "plugin.json", plugin_path)
    } else if skill_path.exists() {
        (BundleKind::Skill, "SKILL.md", skill_path)
    } else {
        return Err("Bundle directory must contain plugin.json or SKILL.md".into());
    };

    // Symlink-escape check: canonical manifest file MUST remain inside canonical_dir.
    let canonical_manifest = fs::canonicalize(&raw_manifest_path)
        .map_err(|e| format!("Manifest path not accessible: {e}"))?;
    if !canonical_manifest.starts_with(&canonical_dir) {
        return Err("Manifest symlink escapes the bundle directory".into());
    }

    let content = read_bounded_file(&canonical_manifest)?;
    let dir_name = canonical_dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "extension".into());

    let (id, name, version, description, manifest_map) = match kind {
        BundleKind::Plugin => {
            let parsed: Value = serde_json::from_str(&content)
                .map_err(|e| format!("Invalid plugin.json: {e}"))?;
            let Some(obj) = parsed.as_object() else {
                return Err("plugin.json must be a JSON object".into());
            };
            let raw_name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&dir_name);
            let name = sanitize_single_line(raw_name, MAX_NAME_CHARS);
            let name = if name.is_empty() {
                sanitize_single_line(&dir_name, MAX_NAME_CHARS)
            } else {
                name
            };
            let raw_id = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| slug_from_text(&name));
            let id = validate_extension_id(&raw_id, "Plugin ID")?;
            let version = obj
                .get("version")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 64))
                .filter(|s| !s.is_empty());
            let description = obj
                .get("description")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, MAX_DESC_CHARS))
                .unwrap_or_default();
            let mut redacted = Map::new();
            for (k, v) in obj {
                redacted.insert(k.clone(), redact_value(k, v.clone()));
            }
            (id, name, version, description, redacted)
        }
        BundleKind::Skill => {
            let (parsed_name, desc, version) = parse_skill_frontmatter(&content);
            let name = if parsed_name.is_empty() {
                sanitize_single_line(&dir_name, MAX_NAME_CHARS)
            } else {
                parsed_name
            };
            let id = validate_extension_id(&slug_from_text(&name), "Skill ID")?;
            let preview: String = content.chars().take(1200).collect();
            let safe_preview = if looks_like_raw_secret(&preview) {
                "[REDACTED — manifest contains secret-like text]".to_string()
            } else {
                preview
            };
            let mut map = Map::new();
            map.insert("name".into(), Value::String(name.clone()));
            if let Some(ref v) = version {
                map.insert("version".into(), Value::String(v.clone()));
            }
            if !desc.is_empty() {
                map.insert("description".into(), Value::String(desc.clone()));
            }
            map.insert("preview".into(), Value::String(safe_preview));
            (id, name, version, desc, map)
        }
    };

    let bundle = PluginBundle {
        id: id.clone(),
        name,
        kind,
        version,
        description,
        enabled: true,
        path: canonical_dir.to_string_lossy().to_string(),
        manifest_file: manifest_name.into(),
    };
    let inspection = PluginInspection {
        id,
        kind,
        manifest_file: manifest_name.into(),
        manifest: manifest_map,
    };
    Ok((bundle, inspection))
}

fn parse_tools_json(val: &Value) -> Vec<McpToolMeta> {
    let items = val
        .get("result")
        .and_then(|r| r.get("tools"))
        .or_else(|| val.get("tools"))
        .and_then(Value::as_array);
    let Some(arr) = items else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(name_raw) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let name = sanitize_single_line(name_raw, MAX_TOOL_NAME_CHARS);
        if name.is_empty() {
            continue;
        }
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(|d| sanitize_single_line(d, MAX_TOOL_DESC_CHARS))
            .unwrap_or_default();
        let input_schema = item.get("inputSchema").cloned();
        out.push(McpToolMeta {
            name,
            description,
            input_schema,
        });
        if out.len() >= MAX_TOOLS {
            break;
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn read_line_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    buf.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if buf.is_empty() {
                Ok(None)
            } else {
                Ok(Some(String::from_utf8_lossy(buf).into_owned()))
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(take) > max_bytes {
                reader.consume(take);
                return Ok(None);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(Some(String::from_utf8_lossy(buf).into_owned()));
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Ok(None);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn spawn_capped_stdio_reader(stdout: ChildStdout) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::sync_channel::<String>(MAX_MCP_CHANNEL_CAP);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        while let Ok(Some(line)) = read_line_capped(&mut reader, &mut buf, MAX_MCP_LINE_BYTES) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    rx
}

#[cfg(test)]
fn build_mcp_curl_config(
    url: &str,
    secret: Option<&str>,
    headers: &HashMap<String, String>,
) -> Result<String, String> {
    let url = validate_mcp_url(url)?;
    let is_http = url.starts_with("http://");
    let mut cfg = String::new();
    cfg.push_str("silent\nshow-error\n");
    cfg.push_str(&format!("max-time = {}\n", PROBE_TIMEOUT.as_secs()));
    cfg.push_str("connect-timeout = 10\n");
    cfg.push_str("max-filesize = 1048576\n");
    cfg.push_str("max-redirs = 0\n");
    if is_http {
        cfg.push_str("proto = \"=http\"\n");
        cfg.push_str("noproxy = \"127.0.0.1,localhost,::1\"\n");
    } else {
        cfg.push_str("proto = \"=https\"\n");
        cfg.push_str("tlsv1.2\n");
    }
    cfg.push_str("request = \"POST\"\n");
    cfg.push_str("header = \"Content-Type: application/json\"\n");
    cfg.push_str("header = \"Accept: application/json\"\n");
    if let Some(val) = secret {
        if val.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
            return Err("Vault secret contains invalid header characters".into());
        }
        let escaped = val.replace('\\', "\\\\").replace('"', "\\\"");
        cfg.push_str(&format!("header = \"Authorization: Bearer {escaped}\"\n"));
    }
    let mut sorted_headers: Vec<_> = headers.iter().collect();
    sorted_headers.sort_by_key(|(k, _)| *k);
    for (k, v) in sorted_headers {
        if k.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0' | b':'))
            || v.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
        {
            return Err(format!("MCP header '{k}' contains invalid characters"));
        }
        let ek = k.replace('\\', "\\\\").replace('"', "\\\"");
        let ev = v.replace('\\', "\\\\").replace('"', "\\\"");
        cfg.push_str(&format!("header = \"{ek}: {ev}\"\n"));
    }
    let safe_url = url.replace('\\', "\\\\").replace('"', "\\\"");
    cfg.push_str(&format!("url = \"{safe_url}\"\n"));
    Ok(cfg)
}

fn probe_stdio_tools(server: &McpServer) -> Result<Vec<McpToolMeta>, String> {
    let cmd = server
        .command
        .as_deref()
        .ok_or_else(|| "stdio server is missing a command".to_string())?;
    let cmd = validate_mcp_command(cmd)?;
    let args = validate_mcp_args(server.args.clone())?;
    let mut command = no_window(Command::new(&cmd));
    command
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(ref secret_name) = server.secret_name {
        if let Some(val) = read_secret_internal(secret_name) {
            // Pass Vault secret via environment only, never in argv.
            command.env("KOVA_MCP_SECRET", val);
        }
    }
    for (k, v) in &server.env {
        if !is_blocked_mcp_env_key(k) {
            command.env(k, v);
        }
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Failed spawning MCP server '{cmd}': {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed opening MCP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed opening MCP stdout".to_string())?;

    let rx = spawn_capped_stdio_reader(stdout);

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "kova-agent", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let _ = writeln!(stdin, "{init_req}");
    let _ = stdin.flush();
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let _ = wait_mcp_response(&rx, 1, deadline);
    let _ = writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    let list_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    });
    let _ = writeln!(stdin, "{list_req}");
    let _ = stdin.flush();
    let tools = wait_mcp_response(&rx, 2, deadline)
        .map(|val| parse_tools_json(&val))
        .unwrap_or_default();
    drop(stdin);
    crate::governor::kill_process_tree(&mut child);
    Ok(tools)
}

fn wait_mcp_response(rx: &mpsc::Receiver<String>, target_id: i64, deadline: Instant) -> Option<Value> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let rem = deadline.saturating_duration_since(now);
        match rx.recv_timeout(rem) {
            Ok(line) => {
                if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                    if val.get("id").and_then(Value::as_i64) == Some(target_id) {
                        return Some(val);
                    }
                }
            }
            Err(_) => return None,
        }
    }
}

fn probe_https_tools(server: &McpServer) -> Result<Vec<McpToolMeta>, String> {
    let secret_val = server
        .secret_name
        .as_deref()
        .and_then(read_secret_internal);
    let val = http_mcp_rpc_call(
        server,
        &server.id,
        "tools/list",
        &json!({}),
        secret_val.as_deref(),
        PROBE_TIMEOUT,
    )?;
    Ok(parse_tools_json(&val))
}

fn format_mcp_call_result(val: &Value) -> Result<String, String> {
    if let Some(err) = val.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP tool call error");
        return Err(msg.to_string());
    }
    let result = val.get("result").unwrap_or(val);
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let body = if let Some(parts) = result.get("content").and_then(Value::as_array) {
        let mut texts = Vec::new();
        for p in parts {
            if let Some(t) = p.get("text").and_then(Value::as_str) {
                texts.push(t.to_string());
            }
        }
        if !texts.is_empty() {
            texts.join("\n")
        } else {
            serde_json::to_string_pretty(result).map_err(|e| format!("Format error: {e}"))?
        }
    } else {
        serde_json::to_string_pretty(result).map_err(|e| format!("Format error: {e}"))?
    };
    if is_error {
        Err(body)
    } else {
        Ok(body)
    }
}

fn resolve_mcp_server_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
) -> Result<McpServer, String> {
    let sid = validate_extension_id(server_id, "Server ID")?;
    let store = read_store_at(&store_path()?)?;
    store
        .servers
        .into_iter()
        .find(|s| s.id == sid)
        .or_else(|| {
            discover_external_mcp_servers(repo_root)
                .into_iter()
                .find(|s| s.id == sid)
        })
        .ok_or_else(|| format!("Unknown MCP server: {sid}"))
}

/// Calls a tool on an enabled MCP server (stdio or HTTPS/loopback HTTP).
/// Secret values are resolved strictly in-process and passed via env / headers.
pub(crate) fn call_enabled_mcp_tool_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    let sid = validate_extension_id(server_id, "Server ID")?;
    let tname = validate_text(tool_name, "a tool name", MAX_TOOL_NAME_CHARS)?;
    let server = resolve_mcp_server_for_repo(repo_root, &sid)?;
    if !server.enabled {
        return Err(format!("MCP server '{sid}' is disabled"));
    }
    let secret = server.secret_name.as_deref().and_then(read_secret_internal);
    call_mcp_with_retry(&server, &sid, &tname, &arguments, secret.as_deref())
}

pub(crate) fn mcp_rpc_call_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let sid = validate_extension_id(server_id, "Server ID")?;
    let server = resolve_mcp_server_for_repo(repo_root, &sid)?;
    if !server.enabled {
        return Err(format!("MCP server '{sid}' is disabled"));
    }
    let secret = server.secret_name.as_deref().and_then(read_secret_internal);
    match server.transport {
        McpTransport::Stdio => {
            stdio_mcp_rpc_call(&server, &sid, method, &params, secret.as_deref())
        }
        McpTransport::Https => http_mcp_rpc_call(
            &server,
            &sid,
            method,
            &params,
            secret.as_deref(),
            TOOL_CALL_TIMEOUT,
        ),
    }
}

pub(crate) fn mcp_list_resources_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
) -> Result<Value, String> {
    mcp_rpc_call_for_repo(repo_root, server_id, "resources/list", json!({}))
}

pub(crate) fn mcp_read_resource_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
    uri: &str,
) -> Result<Value, String> {
    mcp_rpc_call_for_repo(
        repo_root,
        server_id,
        "resources/read",
        json!({ "uri": uri }),
    )
}

pub(crate) fn mcp_list_prompts_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
) -> Result<Value, String> {
    mcp_rpc_call_for_repo(repo_root, server_id, "prompts/list", json!({}))
}

pub(crate) fn mcp_get_prompt_for_repo(
    repo_root: Option<&Path>,
    server_id: &str,
    name: &str,
    arguments: Value,
) -> Result<Value, String> {
    mcp_rpc_call_for_repo(
        repo_root,
        server_id,
        "prompts/get",
        json!({ "name": name, "arguments": arguments }),
    )
}

#[allow(dead_code)]
pub(crate) fn call_enabled_mcp_tool(
    server_id: &str,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    call_enabled_mcp_tool_for_repo(None, server_id, tool_name, arguments)
}

fn call_mcp_with_retry(
    server: &McpServer,
    sid: &str,
    tname: &str,
    arguments: &Value,
    secret: Option<&str>,
) -> Result<String, String> {
    // Transport calls perform at most one bounded reconnect internally.
    call_mcp_once(server, sid, tname, arguments, secret)
}

fn is_transient_mcp_error(err: &str) -> bool {
    let l = err.to_ascii_lowercase();
    ["timed out", "timeout", "connection", "502", "503", "504", "broken pipe", "unexpected eof", "reset by peer"]
        .iter()
        .any(|p| l.contains(p))
}

const MAX_WARM_MCP_SESSIONS: usize = 8;
const WARM_MCP_IDLE_TTL: Duration = Duration::from_secs(180);

struct WarmStdioSession {
    fingerprint: String,
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<String>,
    next_id: i64,
    last_used: Instant,
}

struct WarmHttpSession {
    fingerprint: String,
    session_id: Option<String>,
    last_used: Instant,
}

static WARM_STDIO_POOL: OnceLock<Mutex<HashMap<String, WarmStdioSession>>> = OnceLock::new();
static WARM_HTTP_POOL: OnceLock<Mutex<HashMap<String, WarmHttpSession>>> = OnceLock::new();

fn warm_stdio_pool() -> &'static Mutex<HashMap<String, WarmStdioSession>> {
    WARM_STDIO_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn warm_http_pool() -> &'static Mutex<HashMap<String, WarmHttpSession>> {
    WARM_HTTP_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn http_session_fingerprint(
    url: &str,
    secret: Option<&str>,
    headers: &HashMap<String, String>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(url.as_bytes());
    hasher.update([0]);
    if let Some(s) = secret {
        hasher.update([1]);
        hasher.update(s.as_bytes());
    }
    let mut sorted_headers: Vec<_> = headers.iter().collect();
    sorted_headers.sort_by_key(|(k, _)| *k);
    for (k, v) in sorted_headers {
        hasher.update([2]);
        hasher.update(k.as_bytes());
        hasher.update([0]);
        hasher.update(v.as_bytes());
    }
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn get_warm_http_session_id(server_id: &str, fp: &str) -> Option<(bool, Option<String>)> {
    let mut pool = warm_http_pool().lock().ok()?;
    if let Some(sess) = pool.get_mut(server_id) {
        if sess.fingerprint == fp && sess.last_used.elapsed() <= WARM_MCP_IDLE_TTL {
            sess.last_used = Instant::now();
            return Some((true, sess.session_id.clone()));
        }
        pool.remove(server_id);
    }
    None
}

fn evict_warm_http_session(server_id: &str) {
    if let Ok(mut pool) = warm_http_pool().lock() {
        pool.remove(server_id);
    }
}

fn is_http_session_expired_error(err: &str) -> bool {
    err.contains("MCP HTTP 404")
}

fn store_warm_http_session(server_id: &str, fp: String, session_id: Option<String>) {
    if let Ok(mut pool) = warm_http_pool().lock() {
        pool.insert(
            server_id.to_string(),
            WarmHttpSession {
                fingerprint: fp,
                session_id,
                last_used: Instant::now(),
            },
        );
    }
}

fn build_mcp_http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Failed building MCP HTTP client: {e}"))
}

fn http_mcp_post_once(
    client: &reqwest::blocking::Client,
    url: &str,
    secret: Option<&str>,
    headers: &HashMap<String, String>,
    session_id: Option<&str>,
    payload: &str,
) -> Result<(Option<String>, String, String), String> {
    let clean_url = validate_mcp_url(url)?;
    let mut req = client
        .post(&clean_url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", MCP_PROTOCOL_VERSION)
        .body(payload.to_string());

    if let Some(val) = secret {
        if val.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
            return Err("Vault secret contains invalid header characters".into());
        }
        req = req.header("Authorization", format!("Bearer {val}"));
    }
    for (k, v) in headers {
        if k.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0' | b':'))
            || v.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
        {
            return Err(format!("MCP header '{k}' contains invalid characters"));
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(sid) = session_id {
        req = req.header("Mcp-Session-Id", sid);
    }

    let resp = req.send().map_err(|e| {
        let msg = e.to_string();
        secret
            .map(|s| msg.replace(s, "[REDACTED]"))
            .unwrap_or(msg)
    })?;
    let status = resp.status();
    let new_session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mut buf = Vec::new();
    resp.take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading MCP HTTP response: {e}"))?;
    if buf.len() > MAX_HTTP_RESPONSE_BYTES {
        return Err("MCP HTTP response exceeded 4 MiB limit".into());
    }
    let body = String::from_utf8_lossy(&buf).into_owned();
    if !status.is_success() {
        let scrubbed = secret
            .map(|s| body.replace(s, "[REDACTED]"))
            .unwrap_or(body);
        let snippet: String = scrubbed.trim().chars().take(240).collect();
        return Err(if snippet.is_empty() {
            format!("MCP HTTP {status}")
        } else {
            format!("MCP HTTP {status}: {snippet}")
        });
    }
    Ok((new_session_id, content_type, body))
}

fn http_mcp_rpc_call(
    server: &McpServer,
    sid: &str,
    method: &str,
    params: &Value,
    secret: Option<&str>,
    timeout: Duration,
) -> Result<Value, String> {
    let url = server
        .url
        .as_deref()
        .ok_or_else(|| "https server is missing a URL".to_string())?;
    let client = build_mcp_http_client(timeout)?;
    let fp = http_session_fingerprint(url, secret, &server.headers);

    // Bounded reconnect: on an expired session (404) or transient transport
    // failure, evict the warm handle and re-run initialize once, then retry.
    let mut attempt = 0usize;
    loop {
        let session_id = match get_warm_http_session_id(sid, &fp) {
            Some((true, existing_sid)) => existing_sid,
            _ => {
                let init_payload = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": { "name": "kova-agent", "version": env!("CARGO_PKG_VERSION") }
                    }
                })
                .to_string();
                let init_result = http_mcp_post_once(
                    &client,
                    url,
                    secret,
                    &server.headers,
                    None,
                    &init_payload,
                );
                let (new_sid, _, _) = match init_result {
                    Ok(v) => v,
                    Err(e)
                        if attempt == 0
                            && (is_http_session_expired_error(&e)
                                || is_transient_mcp_error(&e)) =>
                    {
                        attempt += 1;
                        evict_warm_http_session(sid);
                        continue;
                    }
                    Err(e) => return Err(e),
                };
                store_warm_http_session(sid, fp.clone(), new_sid.clone());
                let notify_payload = json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized"
                })
                .to_string();
                let _ = http_mcp_post_once(
                    &client,
                    url,
                    secret,
                    &server.headers,
                    new_sid.as_deref(),
                    &notify_payload,
                );
                new_sid
            }
        };

        let req_id = 2i64;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params
        })
        .to_string();
        let call_result = http_mcp_post_once(
            &client,
            url,
            secret,
            &server.headers,
            session_id.as_deref(),
            &payload,
        )
        .and_then(|(_, content_type, body)| {
            parse_sse_or_json_rpc(sid, &content_type, &body, req_id)
        });
        match call_result {
            Ok(val) => return Ok(val),
            Err(e)
                if attempt == 0
                    && (is_http_session_expired_error(&e) || is_transient_mcp_error(&e)) =>
            {
                attempt += 1;
                evict_warm_http_session(sid);
                continue;
            }
            Err(e) => return Err(e),
        }
    }
}

fn warm_session_fingerprint(
    cmd: &str,
    args: &[String],
    secret: Option<&str>,
    env: &HashMap<String, String>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(cmd.as_bytes());
    hasher.update([0]);
    for a in args {
        hasher.update(a.as_bytes());
        hasher.update([0]);
    }
    if let Some(s) = secret {
        hasher.update([1]);
        hasher.update(s.as_bytes());
    }
    let mut sorted_env: Vec<_> = env.iter().collect();
    sorted_env.sort_by_key(|(k, _)| *k);
    for (k, v) in sorted_env {
        hasher.update([2]);
        hasher.update(k.as_bytes());
        hasher.update([0]);
        hasher.update(v.as_bytes());
    }
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn evict_warm_session(mut sess: WarmStdioSession) {
    drop(sess.stdin);
    crate::governor::kill_process_tree(&mut sess.child);
}

pub(crate) fn evict_all_warm_mcp_sessions() -> usize {
    let drained: Vec<_> = match warm_stdio_pool().lock() {
        Ok(mut pool) => pool.drain().collect(),
        Err(_) => return 0,
    };
    let count = drained.len();
    for (_, sess) in drained {
        evict_warm_session(sess);
    }
    let http_count = warm_http_pool()
        .lock()
        .map(|mut p| {
            let n = p.len();
            p.clear();
            n
        })
        .unwrap_or(0);
    invalidate_all_mcp_discovery_cache();
    count + http_count
}

pub(crate) fn warm_mcp_pool_count() -> usize {
    match warm_stdio_pool().lock() {
        Ok(mut pool) => {
            prune_warm_sessions(&mut pool);
            pool.len()
        }
        Err(_) => 0,
    }
}

#[tauri::command]
pub fn extensions_mcp_pool_status() -> Result<Vec<Value>, String> {
    let mut pool = warm_stdio_pool().lock().map_err(|_| "mcp pool lock poisoned")?;
    prune_warm_sessions(&mut pool);
    let mut out = Vec::new();
    for (server_id, sess) in pool.iter() {
        out.push(json!({
            "serverId": server_id,
            "pid": sess.child.id(),
            "idleSecs": sess.last_used.elapsed().as_secs(),
            "requestsHandled": sess.next_id.saturating_sub(1),
        }));
    }
    Ok(out)
}

#[tauri::command]
pub fn extensions_mcp_pool_evict(server_id: Option<String>) -> Result<Value, String> {
    let target = server_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    match target.as_deref() {
        None | Some("all") => Ok(json!({ "evicted": evict_all_warm_mcp_sessions() })),
        Some(id) => {
            let removed = {
                let mut pool = warm_stdio_pool().lock().map_err(|_| "mcp pool lock poisoned")?;
                pool.remove(id)
            };
            if let Some(sess) = removed {
                evict_warm_session(sess);
                Ok(json!({ "evicted": 1 }))
            } else {
                Ok(json!({ "evicted": 0 }))
            }
        }
    }
}

fn prune_warm_sessions(pool: &mut HashMap<String, WarmStdioSession>) {
    let stale: Vec<String> = pool
        .iter_mut()
        .filter_map(|(id, sess)| {
            let expired = sess.last_used.elapsed() > WARM_MCP_IDLE_TTL;
            let exited = !matches!(sess.child.try_wait(), Ok(None));
            if expired || exited {
                Some(id.clone())
            } else {
                None
            }
        })
        .collect();
    for id in stale {
        if let Some(sess) = pool.remove(&id) {
            evict_warm_session(sess);
        }
    }
    while pool.len() >= MAX_WARM_MCP_SESSIONS {
        let oldest = pool
            .iter()
            .min_by_key(|(_, s)| s.last_used)
            .map(|(id, _)| id.clone());
        let Some(id) = oldest else { break };
        if let Some(sess) = pool.remove(&id) {
            evict_warm_session(sess);
        }
    }
}

pub(crate) fn close_warm_mcp_session(server_id: &str) {
    if let Ok(mut pool) = warm_stdio_pool().lock() {
        if let Some(sess) = pool.remove(server_id) {
            evict_warm_session(sess);
        }
    }
    if let Ok(mut pool) = warm_http_pool().lock() {
        pool.remove(server_id);
    }
    invalidate_mcp_discovery_cache(server_id);
}

fn spawn_warm_stdio_session(
    cmd: &str,
    args: &[String],
    sid: &str,
    tname: &str,
    secret: Option<&str>,
    env: &HashMap<String, String>,
    fingerprint: String,
) -> Result<WarmStdioSession, String> {
    let mut command = no_window(Command::new(cmd));
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(s) = secret {
        command.env("KOVA_MCP_SECRET", s);
    }
    for (k, v) in env {
        if !is_blocked_mcp_env_key(k) {
            command.env(k, v);
        }
    }
    crate::governor::configure_process_group(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Failed spawning MCP server '{cmd}': {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed opening MCP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed opening MCP stdout".to_string())?;
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "kova-agent", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let rx = spawn_capped_stdio_reader(stdout);
    let deadline = Instant::now() + PROBE_TIMEOUT;
    if writeln!(stdin, "{init_req}").is_err()
        || stdin.flush().is_err()
        || wait_mcp_response(&rx, 1, deadline).is_none()
    {
        drop(stdin);
        crate::governor::kill_process_tree(&mut child);
        return Err(format!("MCP server '{sid}' timed out calling '{tname}'"));
    }
    let _ = writeln!(
        stdin,
        "{}",
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
    );
    Ok(WarmStdioSession {
        fingerprint,
        child,
        stdin,
        rx,
        next_id: 2,
        last_used: Instant::now(),
    })
}

fn stdio_mcp_rpc_call_once(
    server: &McpServer,
    sid: &str,
    method: &str,
    params: &Value,
    secret: Option<&str>,
) -> Result<Value, String> {
    let cmd = validate_mcp_command(server.command.as_deref().unwrap_or(""))?;
    let args = validate_mcp_args(server.args.clone())?;
    let fp = warm_session_fingerprint(&cmd, &args, secret, &server.env);
    let mut cached: Option<WarmStdioSession> = None;
    if let Ok(mut pool) = warm_stdio_pool().lock() {
        prune_warm_sessions(&mut pool);
        if let Some(sess) = pool.remove(sid) {
            if sess.fingerprint == fp {
                cached = Some(sess);
            } else {
                evict_warm_session(sess);
            }
        }
    }
    let mut sess = match cached {
        Some(mut s) => {
            if matches!(s.child.try_wait(), Ok(None)) {
                s
            } else {
                evict_warm_session(s);
                spawn_warm_stdio_session(&cmd, &args, sid, method, secret, &server.env, fp)?
            }
        }
        None => spawn_warm_stdio_session(&cmd, &args, sid, method, secret, &server.env, fp)?,
    };

    // Drain any pending server notifications before writing a new request so the
    // bounded channel never fills and deadlocks the stdout reader thread.
    while let Ok(line) = sess.rx.try_recv() {
        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
            if let Some(notif_method) = val.get("method").and_then(Value::as_str) {
                handle_mcp_notification(sid, notif_method);
            }
        }
    }

    let req_id = sess.next_id;
    sess.next_id += 1;
    let call_req = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": method,
        "params": params
    });
    let deadline = Instant::now() + TOOL_CALL_TIMEOUT;
    if writeln!(sess.stdin, "{call_req}").is_err() || sess.stdin.flush().is_err() {
        evict_warm_session(sess);
        return Err(format!(
            "MCP stdio connection to '{sid}' broken (broken pipe) calling '{method}'"
        ));
    }
    let matched = wait_mcp_response(&sess.rx, req_id, deadline);
    let Some(val) = matched else {
        let exited = !matches!(sess.child.try_wait(), Ok(None));
        evict_warm_session(sess);
        return Err(if exited {
            format!(
                "MCP stdio server '{sid}' exited unexpectedly (unexpected eof) calling '{method}'"
            )
        } else {
            format!("MCP server '{sid}' timed out calling '{method}'")
        });
    };
    if matches!(sess.child.try_wait(), Ok(None)) {
        sess.last_used = Instant::now();
        if let Ok(mut pool) = warm_stdio_pool().lock() {
            prune_warm_sessions(&mut pool);
            pool.insert(sid.to_string(), sess);
        } else {
            evict_warm_session(sess);
        }
    } else {
        evict_warm_session(sess);
    }
    Ok(val)
}

fn stdio_mcp_rpc_call(
    server: &McpServer,
    sid: &str,
    method: &str,
    params: &Value,
    secret: Option<&str>,
) -> Result<Value, String> {
    let first = stdio_mcp_rpc_call_once(server, sid, method, params, secret);
    match first {
        Err(e) if is_transient_mcp_error(&e) => {
            // Dead warm handle was already evicted (kill_process_tree); re-initialize
            // a fresh process once and retry the call.
            close_warm_mcp_session(sid);
            stdio_mcp_rpc_call_once(server, sid, method, params, secret)
        }
        other => other,
    }
}

fn call_mcp_once(
    server: &McpServer,
    sid: &str,
    tname: &str,
    arguments: &Value,
    secret: Option<&str>,
) -> Result<String, String> {
    let secret = secret.map(str::to_string);
    let params = json!({ "name": tname, "arguments": arguments });
    let val = match server.transport {
        McpTransport::Stdio => {
            stdio_mcp_rpc_call(server, sid, "tools/call", &params, secret.as_deref())?
        }
        McpTransport::Https => http_mcp_rpc_call(
            server,
            sid,
            "tools/call",
            &params,
            secret.as_deref(),
            TOOL_CALL_TIMEOUT,
        )?,
    };
    let raw_out = format_mcp_call_result(&val)?;
    Ok(secret
        .as_deref()
        .map(|s| raw_out.replace(s, "[REDACTED]"))
        .unwrap_or(raw_out))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MountedMcpTool {
    pub fn_name: String,
    pub server_id: String,
    pub tool_name: String,
    pub description: String,
    pub input_schema: Option<Value>,
}

fn sanitize_fn_segment(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= max_len {
            break;
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "tool".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Formats a provider-safe function name (`^[a-zA-Z0-9_-]{1,64}$`) for a
/// dynamically mounted MCP tool: `mcp__<serverId>__<toolName>`.
pub(crate) fn dynamic_mcp_tool_name(server_id: &str, tool_name: &str) -> String {
    let sid = sanitize_fn_segment(server_id, 24);
    let max_tool = 64usize.saturating_sub(5 + sid.len() + 2).max(1);
    let tname = sanitize_fn_segment(tool_name, max_tool);
    format!("mcp__{sid}__{tname}")
}

/// Parses `mcp__<serverId>__<toolName>` strictly into validated segments.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn parse_dynamic_mcp_tool_name(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix("mcp__")?;
    let (sid, tname) = rest.split_once("__")?;
    if sid.is_empty() || tname.is_empty() || sid.len() > 64 || tname.len() > 64 {
        return None;
    }
    let valid_seg = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    };
    if !valid_seg(sid) || !valid_seg(tname) {
        return None;
    }
    Some((sid.to_string(), tname.to_string()))
}

fn parse_external_mcp_entry(raw_id: &str, entry: &Value) -> Option<McpServer> {
    let id = validate_extension_id(raw_id, "Server ID").ok()?;
    let obj = entry.as_object()?;
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let mut env = HashMap::new();
    if let Some(env_obj) = obj.get("env").or_else(|| obj.get("environment")).and_then(Value::as_object) {
        for (k, v) in env_obj {
            if let Some(vs) = v.as_str() {
                env.insert(k.clone(), vs.to_string());
            }
        }
    }
    let mut headers = HashMap::new();
    if let Some(hdr_obj) = obj.get("headers").and_then(Value::as_object) {
        for (k, v) in hdr_obj {
            if let Some(vs) = v.as_str() {
                headers.insert(k.clone(), vs.to_string());
            }
        }
    }
    if let Some(url) = obj.get("url").and_then(Value::as_str).filter(|u| !u.trim().is_empty()) {
        return Some(McpServer {
            name: id.clone(),
            id,
            transport: McpTransport::Https,
            command: None,
            args: Vec::new(),
            url: Some(url.to_string()),
            secret_name: None,
            enabled,
            env,
            headers,
        });
    }
    // Claude Code: {"command": "npx", "args": [...]}
    // OpenCode:    {"command": ["npx", ...], "type": "local"}
    let (command, args) = if let Some(cmd_str) = obj.get("command").and_then(Value::as_str) {
        let a = obj
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        (cmd_str.to_string(), a)
    } else {
        let arr = obj.get("command").and_then(Value::as_array)?;
        let mut iter = arr.iter().filter_map(Value::as_str);
        let cmd_str = iter.next()?.to_string();
        let a = iter.map(str::to_string).collect::<Vec<_>>();
        (cmd_str, a)
    };
    if command.trim().is_empty() {
        return None;
    }
    Some(McpServer {
        name: id.clone(),
        id,
        transport: McpTransport::Stdio,
        command: Some(command),
        args,
        url: None,
        secret_name: None,
        enabled,
        env,
        headers,
    })
}

fn read_external_mcp_file(path: &Path, root_key: &str) -> Vec<McpServer> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(map) = val.get(root_key).and_then(Value::as_object) else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(k, v)| parse_external_mcp_entry(k, v))
        .collect()
}

/// Read-only auto-discovery of MCP servers from Claude Code and OpenCode configs.
pub(crate) fn discover_external_mcp_servers(repo_root: Option<&Path>) -> Vec<McpServer> {
    let mut found: Vec<McpServer> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_all = |servers: Vec<McpServer>| {
        for s in servers {
            if seen.insert(s.id.clone()) {
                found.push(s);
            }
        }
    };
    if let Some(root) = repo_root {
        push_all(read_external_mcp_file(&root.join(".mcp.json"), "mcpServers"));
        push_all(read_external_mcp_file(
            &root.join(".claude").join("settings.json"),
            "mcpServers",
        ));
        push_all(read_external_mcp_file(&root.join("opencode.json"), "mcp"));
    }
    if let Some(home) = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|h| !h.is_empty()))
        .map(PathBuf::from)
    {
        push_all(read_external_mcp_file(&home.join(".claude.json"), "mcpServers"));
        push_all(read_external_mcp_file(
            &home.join(".config").join("opencode").join("opencode.json"),
            "mcp",
        ));
    }
    found
}

/// Probes enabled MCP servers (user's `~/.kova/extensions.json` plus any
/// discovered Claude Code / OpenCode servers whose id is not already defined)
/// and returns up to `max_total` dynamically mountable tools for a single run.
pub(crate) fn discover_enabled_mcp_tools_for_repo(
    repo_root: Option<&Path>,
    max_total: usize,
) -> Vec<MountedMcpTool> {
    if max_total == 0 {
        return Vec::new();
    }
    let mut servers = store_path()
        .ok()
        .and_then(|p| read_store_at(&p).ok())
        .map(|s| s.servers)
        .unwrap_or_default();
    let existing_ids: std::collections::HashSet<String> =
        servers.iter().map(|s| s.id.clone()).collect();
    for ext in discover_external_mcp_servers(repo_root) {
        if !existing_ids.contains(&ext.id) {
            servers.push(ext);
        }
    }
    let mut mounted = Vec::new();
    let mut seen_names = std::collections::HashSet::new();

    for server in servers.into_iter().filter(|s| s.enabled) {
        if mounted.len() >= max_total {
            break;
        }
        let discovered = if let Some(cached) = cached_discovered_tools(&server.id) {
            cached
        } else {
            let tools = match server.transport {
                McpTransport::Stdio => probe_stdio_tools(&server),
                McpTransport::Https => probe_https_tools(&server),
            };
            let Ok(tools) = tools else {
                continue;
            };
            cache_discovered_tools(&server.id, tools.clone());
            tools
        };
        for tool in discovered {
            if mounted.len() >= max_total {
                break;
            }
            let base_name = dynamic_mcp_tool_name(&server.id, &tool.name);
            if !seen_names.insert(base_name.clone()) {
                continue;
            }
            let desc = if tool.description.trim().is_empty() {
                format!("MCP tool '{}/{}'.", server.id, tool.name)
            } else {
                format!("[MCP {}] {}", server.id, tool.description.trim())
            };
            mounted.push(MountedMcpTool {
                fn_name: base_name,
                server_id: server.id.clone(),
                tool_name: tool.name,
                description: desc.chars().take(MAX_TOOL_DESC_CHARS).collect(),
                input_schema: tool.input_schema,
            });
        }
    }
    mounted
}

/// Probes enabled MCP servers and returns up to `max_total` dynamically
/// mountable tools for a single agent run. Unreachable servers are skipped
/// gracefully so runs never stall when an optional server is offline.
pub(crate) fn discover_enabled_mcp_tools(max_total: usize) -> Vec<MountedMcpTool> {
    discover_enabled_mcp_tools_for_repo(None, max_total)
}

// ---------------------------------------------------------------------------
// Tauri IPC commands (exact camelCase payloads matching PR #266)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn mcp_server_list(lock: State<'_, ExtensionsLock>) -> Result<Vec<McpServer>, String> {
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let mut servers = read_store_at(&store_path()?)?.servers;
    let existing_ids: std::collections::HashSet<String> =
        servers.iter().map(|s| s.id.clone()).collect();
    for ext in discover_external_mcp_servers(None) {
        if !existing_ids.contains(&ext.id) {
            servers.push(ext);
        }
    }
    Ok(servers)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn mcp_server_add(
    lock: State<'_, ExtensionsLock>,
    id: String,
    name: String,
    transport: McpTransport,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    secret_name: Option<String>,
    env: Option<HashMap<String, String>>,
    headers: Option<HashMap<String, String>>,
) -> Result<McpServer, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let name = validate_text(&name, "a server name", MAX_NAME_CHARS)?;
    let secret_name = validate_secret_name(secret_name)?;
    let env = env.unwrap_or_default();
    let headers = headers.unwrap_or_default();
    let server = match transport {
        McpTransport::Stdio => {
            let cmd = validate_mcp_command(command.as_deref().unwrap_or(""))?;
            let clean_args = validate_mcp_args(args.unwrap_or_default())?;
            McpServer {
                id,
                name,
                transport,
                command: Some(cmd),
                args: clean_args,
                url: None,
                secret_name,
                enabled: true,
                env,
                headers,
            }
        }
        McpTransport::Https => {
            if command.as_deref().is_some_and(|c| !c.trim().is_empty()) {
                return Err("HTTPS servers use a URL, not a command".into());
            }
            let clean_url = validate_mcp_url(url.as_deref().unwrap_or(""))?;
            McpServer {
                id,
                name,
                transport,
                command: None,
                args: Vec::new(),
                url: Some(clean_url),
                secret_name,
                enabled: true,
                env,
                headers,
            }
        }
    };

    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    if let Some(pos) = store.servers.iter().position(|s| s.id == server.id) {
        store.servers[pos] = server.clone();
    } else {
        if store.servers.len() >= MAX_SERVERS {
            return Err(format!("Maximum of {MAX_SERVERS} MCP servers reached"));
        }
        store.servers.push(server.clone());
    }
    write_store_at(&path, &store)?;
    invalidate_mcp_discovery_cache(&server.id);
    Ok(server)
}

#[tauri::command]
pub fn mcp_server_set_enabled(
    lock: State<'_, ExtensionsLock>,
    id: String,
    enabled: bool,
) -> Result<McpServer, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    let Some(server) = store.servers.iter_mut().find(|s| s.id == id) else {
        return Err(format!("Unknown MCP server: {id}"));
    };
    server.enabled = enabled;
    let updated = server.clone();
    write_store_at(&path, &store)?;
    close_warm_mcp_session(&id);
    Ok(updated)
}

#[tauri::command]
pub fn mcp_server_remove(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<RemoveResult, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    let before = store.servers.len();
    store.servers.retain(|s| s.id != id);
    let removed = store.servers.len() != before;
    if removed {
        write_store_at(&path, &store)?;
        close_warm_mcp_session(&id);
    }
    Ok(RemoveResult { removed })
}

#[tauri::command]
pub async fn mcp_server_tools(app: tauri::AppHandle, id: String) -> Result<Vec<McpToolMeta>, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || mcp_server_tools_blocking(app.state::<ExtensionsLock>(), id)).await
}

fn mcp_server_tools_blocking(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<Vec<McpToolMeta>, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let server = {
        let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
        resolve_mcp_server_for_repo(None, &id)?
    };
    if !server.enabled {
        return Ok(Vec::new());
    }
    if let Some(cached) = cached_discovered_tools(&id) {
        return Ok(cached);
    }
    let tools = match server.transport {
        McpTransport::Stdio => probe_stdio_tools(&server),
        McpTransport::Https => probe_https_tools(&server),
    }?;
    cache_discovered_tools(&id, tools.clone());
    Ok(tools)
}

#[tauri::command]
pub async fn mcp_server_resources(id: String) -> Result<Value, String> {
    crate::util::run_blocking(move || mcp_list_resources_for_repo(None, &id)).await
}

#[tauri::command]
pub async fn mcp_server_resource_read(id: String, uri: String) -> Result<Value, String> {
    crate::util::run_blocking(move || mcp_read_resource_for_repo(None, &id, &uri)).await
}

#[tauri::command]
pub async fn mcp_server_prompts(id: String) -> Result<Value, String> {
    crate::util::run_blocking(move || mcp_list_prompts_for_repo(None, &id)).await
}

#[tauri::command]
pub async fn mcp_server_prompt_get(
    id: String,
    name: String,
    arguments: Option<Value>,
) -> Result<Value, String> {
    crate::util::run_blocking(move || {
        mcp_get_prompt_for_repo(None, &id, &name, arguments.unwrap_or_else(|| json!({})))
    })
    .await
}

#[tauri::command]
pub fn plugin_bundle_list(lock: State<'_, ExtensionsLock>) -> Result<Vec<PluginBundle>, String> {
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    Ok(read_store_at(&store_path()?)?.bundles)
}

#[tauri::command]
pub fn plugin_bundle_inspect(path: String) -> Result<PluginInspection, String> {
    let (_bundle, inspection) = inspect_bundle_path(&path)?;
    Ok(inspection)
}

#[tauri::command]
pub fn plugin_bundle_add(
    lock: State<'_, ExtensionsLock>,
    path: String,
) -> Result<PluginBundle, String> {
    let (bundle, _inspection) = inspect_bundle_path(&path)?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    if let Some(pos) = store.bundles.iter().position(|b| b.id == bundle.id) {
        store.bundles[pos] = bundle.clone();
    } else {
        if store.bundles.len() >= MAX_BUNDLES {
            return Err(format!("Maximum of {MAX_BUNDLES} bundles reached"));
        }
        store.bundles.push(bundle.clone());
    }
    write_store_at(&store_file, &store)?;
    Ok(bundle)
}

#[tauri::command]
pub fn plugin_bundle_set_enabled(
    lock: State<'_, ExtensionsLock>,
    id: String,
    enabled: bool,
) -> Result<PluginBundle, String> {
    let id = validate_extension_id(&id, "Bundle ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    let Some(bundle) = store.bundles.iter_mut().find(|b| b.id == id) else {
        return Err(format!("Unknown bundle: {id}"));
    };
    bundle.enabled = enabled;
    let updated = bundle.clone();
    write_store_at(&store_file, &store)?;
    Ok(updated)
}

#[tauri::command]
pub fn plugin_bundle_remove(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<RemoveResult, String> {
    let id = validate_extension_id(&id, "Bundle ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    let before = store.bundles.len();
    store.bundles.retain(|b| b.id != id);
    let removed = store.bundles.len() != before;
    if removed {
        write_store_at(&store_file, &store)?;
    }
    Ok(RemoveResult { removed })
}

#[cfg(test)]
mod tests {
    #[test]
    fn mcp_transient_error_classifier_matches_network_and_rejects_auth_errors() {
        assert!(is_transient_mcp_error("MCP server 'x' timed out calling 'y'"));
        assert!(is_transient_mcp_error("HTTP 503 Service Unavailable"));
        assert!(is_transient_mcp_error("Connection reset by peer"));
        assert!(!is_transient_mcp_error("Unknown MCP server: x"));
        assert!(!is_transient_mcp_error("HTTP 401 Unauthorized"));
    }

    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("kova-ext-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn command_validation_blocks_traversal_and_shell_chars() {
        assert_eq!(validate_mcp_command("npx").unwrap(), "npx");
        assert_eq!(validate_mcp_command("ox-ctx").unwrap(), "ox-ctx");
        assert_eq!(validate_mcp_command("/usr/bin/node").unwrap(), "/usr/bin/node");
        for bad in ["../bin/sh", "node;id", "npx && whoami", "cmd|cat", ""] {
            assert!(validate_mcp_command(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn url_and_secret_validation_reject_raw_secrets_and_remote_http() {
        assert!(validate_mcp_url("https://mcp.example.com/rpc").is_ok());
        assert!(validate_mcp_url("http://127.0.0.1:8787/mcp").is_ok());
        assert!(validate_mcp_url("http://evil.example.com/mcp").is_err());
        assert!(validate_mcp_url("https://user:pass@mcp.example.com").is_err());
        assert!(validate_mcp_url("https://mcp.example.com/?key=sk-123456").is_err());

        assert_eq!(validate_secret_name(Some("mcp_github_token".into())).unwrap(), Some("mcp_github_token".into()));
        assert!(validate_secret_name(Some("sk-ant-api03-secret".into())).is_err());
        assert!(validate_secret_name(Some("ghp_1234567890".into())).is_err());
        assert!(validate_secret_name(Some("noseparator".into())).is_err());
    }

    #[test]
    fn bundle_inspection_blocks_traversal_and_redacts_manifest_secrets() {
        let dir = temp_dir("plugin");
        let manifest = json!({
            "id": "demo-plugin",
            "name": "Demo Plugin",
            "version": "1.0.0",
            "description": "Safe read-only helper",
            "apiKey": "should-not-leak",
            "note": "contains ghp_secretvalue123"
        });
        fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();

        let (bundle, insp) = inspect_bundle_path(&dir.to_string_lossy()).unwrap();
        assert_eq!(bundle.id, "demo-plugin");
        assert_eq!(bundle.kind, BundleKind::Plugin);
        assert_eq!(insp.manifest.get("apiKey").and_then(Value::as_str), Some("[REDACTED]"));
        assert_eq!(insp.manifest.get("note").and_then(Value::as_str), Some("[REDACTED]"));

        assert!(inspect_bundle_path(&format!("{}/../other", dir.display())).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skill_bundle_parses_frontmatter_and_rejects_missing_manifest() {
        let dir = temp_dir("skill");
        fs::write(
            dir.join("SKILL.md"),
            "---\nname: Clean Diff\nversion: 0.2.0\ndescription: Reviews git diffs cleanly\n---\n# Clean Diff\n",
        )
        .unwrap();
        let (bundle, insp) = inspect_bundle_path(&dir.to_string_lossy()).unwrap();
        assert_eq!(bundle.kind, BundleKind::Skill);
        assert_eq!(bundle.id, "clean-diff");
        assert_eq!(bundle.version.as_deref(), Some("0.2.0"));
        assert_eq!(insp.manifest_file, "SKILL.md");

        let empty = temp_dir("empty");
        assert!(inspect_bundle_path(&empty.to_string_lossy()).is_err());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty);
    }

    #[cfg(unix)]
    #[test]
    fn bundle_inspection_blocks_symlink_escape() {
        use std::os::unix::fs::symlink;
        let bundle_dir = temp_dir("sym-bundle");
        let outside = temp_dir("sym-outside");
        fs::write(outside.join("plugin.json"), r#"{"name":"escaped"}"#).unwrap();
        symlink(outside.join("plugin.json"), bundle_dir.join("plugin.json")).unwrap();

        let err = inspect_bundle_path(&bundle_dir.to_string_lossy()).unwrap_err();
        assert!(err.contains("escape"), "unexpected error: {err}");

        let _ = fs::remove_dir_all(&bundle_dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn session_context_binds_enabled_only_redacts_secrets_and_caps_bytes() {
        let servers = vec![
            McpServer {
                id: "ctx".into(),
                name: "Context Server".into(),
                transport: McpTransport::Stdio,
                command: Some("ox-ctx".into()),
                args: vec!["--secret-arg".into(), "super_internal_arg".into()],
                url: None,
                secret_name: Some("mcp_ctx_token".into()),
                enabled: true,
                env: HashMap::new(),
                headers: HashMap::new(),
            },
            McpServer {
                id: "off".into(),
                name: "Disabled Server".into(),
                transport: McpTransport::Https,
                command: None,
                args: Vec::new(),
                url: Some("https://mcp.example.com".into()),
                secret_name: None,
                enabled: false,
                env: HashMap::new(),
                headers: HashMap::new(),
            },
        ];
        let bundles = vec![
            PluginBundle {
                id: "diff-skill".into(),
                name: "Diff Helper".into(),
                kind: BundleKind::Skill,
                version: Some("1.0.0".into()),
                description: "Contains ghp_leakyvalue999".into(),
                enabled: true,
                path: "/safe/diff-skill".into(),
                manifest_file: "SKILL.md".into(),
            },
            PluginBundle {
                id: "off-plugin".into(),
                name: "Off Plugin".into(),
                kind: BundleKind::Plugin,
                version: None,
                description: "Should not appear".into(),
                enabled: false,
                path: "/safe/off".into(),
                manifest_file: "plugin.json".into(),
            },
        ];

        assert!(format_session_context_from_store(&[], &[], 2048).is_none());
        let ctx = format_session_context_from_store(&servers, &bundles, 2048).unwrap();
        assert!(ctx.contains("ctx (Context Server, stdio)"));
        assert!(!ctx.contains("Disabled Server"));
        assert!(!ctx.contains("Off Plugin"));
        assert!(!ctx.contains("mcp_ctx_token"));
        assert!(!ctx.contains("super_internal_arg"));
        assert!(!ctx.contains("ghp_leakyvalue999"));
        assert!(ctx.contains("[REDACTED]"));

        let capped = format_session_context_from_store(&servers, &bundles, 48).unwrap();
        assert!(capped.len() <= 48);
    }

    #[test]
    fn format_mcp_call_result_honors_is_error_flag() {
        let ok_res = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "content": [{ "type": "text", "text": "all good" }]
            }
        });
        assert_eq!(format_mcp_call_result(&ok_res).unwrap(), "all good");

        let err_res = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "isError": true,
                "content": [{ "type": "text", "text": "permission denied" }]
            }
        });
        assert_eq!(format_mcp_call_result(&err_res).unwrap_err(), "permission denied");

        let bare_err = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": { "isError": true }
        });
        assert!(format_mcp_call_result(&bare_err).is_err());
    }

    #[test]
    fn mcp_curl_config_and_stdio_line_reader_enforce_limits() {
        let cfg = build_mcp_curl_config(
            "https://mcp.example.com/rpc",
            Some("tok"),
            &HashMap::new(),
        )
        .unwrap();
        assert!(cfg.contains("max-filesize = 1048576"));
        assert!(cfg.contains("connect-timeout = 10"));
        assert!(cfg.contains("max-redirs = 0"));

        let mut reader = BufReader::new(b"hello\nworld\n".as_slice());
        let mut buf = Vec::new();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap().as_deref(), Some("hello\n"));
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap().as_deref(), Some("world\n"));
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap(), None);

        let huge = format!("{}\n", "a".repeat(64));
        let mut huge_reader = BufReader::new(huge.as_bytes());
        assert_eq!(read_line_capped(&mut huge_reader, &mut buf, 16).unwrap(), None);
    }

    #[test]
    fn registry_parser_sanitizes_control_chars_and_requires_https_urls() {
        let root = json!({
            "servers": [{
                "server": {
                    "name": "io.example/demo\u{0007}\u{202e}",
                    "title": "Demo\n\tTitle\u{200b}",
                    "description": "Line1\r\nLine2\x1b[31m",
                    "version": "1.0.0\x00",
                    "remotes": [{ "url": "https://mcp.example.com/sse" }],
                    "packages": [{ "registryType": "npm", "identifier": "@org/pkg\n" }],
                    "websiteUrl": "http://insecure.example.com"
                }
            }, {
                "server": {
                    "name": "io.example/secure",
                    "websiteUrl": "https://secure.example.com"
                }
            }]
        });
        let items = parse_registry_servers(&root);
        assert_eq!(items.len(), 2);
        assert!(!items[0].title.chars().any(char::is_control));
        assert!(!items[0].description.chars().any(char::is_control));
        assert!(!items[0].version.chars().any(char::is_control));
        assert_eq!(items[0].package_name.as_deref(), Some("@org/pkg"));
        assert_eq!(items[0].website_url, None);
        assert_eq!(items[1].website_url.as_deref(), Some("https://secure.example.com"));
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryServerItem {
    pub id: String,
    pub name: String,
    pub title: String,
    pub description: String,
    pub version: String,
    pub url: Option<String>,
    pub package_name: Option<String>,
    pub website_url: Option<String>,
}

fn registry_encode_query(q: &str) -> String {
    let mut out = String::with_capacity(q.len() * 2);
    for b in q.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn slug_registry_id(name: &str) -> String {
    let mut s = String::with_capacity(name.len().min(60));
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            s.push(ch.to_ascii_lowercase());
        } else if !s.ends_with('-') && !s.is_empty() {
            s.push('-');
        }
        if s.len() >= 48 {
            break;
        }
    }
    s.trim_matches('-').to_string()
}

fn parse_registry_servers(root: &Value) -> Vec<RegistryServerItem> {
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(arr) = root.get("servers").and_then(Value::as_array) {
        for entry in arr {
            let srv = entry.get("server").unwrap_or(entry);
            let raw_name = srv.get("name").and_then(Value::as_str).unwrap_or("");
            let name = sanitize_single_line(raw_name, 160);
            if name.is_empty() || !seen.insert(name.clone()) {
                continue;
            }
            let raw_title = srv
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| name.split('/').next_back().unwrap_or(&name));
            let title = sanitize_single_line(raw_title, 80);
            let description = srv
                .get("description")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 240))
                .unwrap_or_default();
            let version = srv
                .get("version")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 32))
                .unwrap_or_default();
            let remote_url = srv
                .get("remotes")
                .and_then(Value::as_array)
                .and_then(|rs| rs.iter().find_map(|r| r.get("url").and_then(Value::as_str)))
                .map(str::trim)
                .filter(|u| {
                    u.starts_with("https://")
                        && !has_control_chars(u)
                        && !u.chars().any(char::is_whitespace)
                })
                .map(str::to_string);
            let package_name = srv
                .get("packages")
                .and_then(Value::as_array)
                .and_then(|ps| {
                    ps.iter().find_map(|p| {
                        let reg = p.get("registryType").and_then(Value::as_str)?;
                        if reg == "npm" {
                            p.get("identifier")
                                .and_then(Value::as_str)
                                .map(|s| sanitize_single_line(s, 160))
                                .filter(|s| !s.is_empty())
                        } else {
                            None
                        }
                    })
                });
            let website_url = srv
                .get("websiteUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|u| {
                    u.starts_with("https://")
                        && !has_control_chars(u)
                        && !u.chars().any(char::is_whitespace)
                })
                .map(str::to_string);
            let id = slug_registry_id(&name);
            if id.is_empty() {
                continue;
            }
            items.push(RegistryServerItem {
                id,
                name,
                title,
                description,
                version,
                url: remote_url,
                package_name,
                website_url,
            });
        }
    }
    items
}

/// Searches the official Model Context Protocol Registry (thousands of live servers).
#[tauri::command]
pub async fn mcp_registry_search(query: String, limit: Option<usize>) -> Result<Vec<RegistryServerItem>, String> {
    crate::util::run_blocking(move || mcp_registry_search_blocking(query, limit)).await
}

fn mcp_registry_search_blocking(query: String, limit: Option<usize>) -> Result<Vec<RegistryServerItem>, String> {
    let q = query.trim();
    let cap = limit.unwrap_or(24).clamp(1, 50);
    let url = if q.is_empty() {
        format!("https://registry.modelcontextprotocol.io/v0/servers?limit={cap}")
    } else {
        format!(
            "https://registry.modelcontextprotocol.io/v0/servers?search={}&limit={cap}",
            registry_encode_query(q)
        )
    };
    let output = no_window(Command::new("curl"))
        .args([
            "-fsSL",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--max-redirs",
            "3",
            "--connect-timeout",
            "10",
            "--max-time",
            "10",
            "--max-filesize",
            "1048576",
            "-A",
            "Mozilla/5.0 (compatible; KovaWork/1.0)",
            &url,
        ])
        .output()
        .map_err(|e| format!("curl unavailable: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "MCP Registry request failed (exit {})",
            output.status.code().unwrap_or(-1)
        ));
    }
    let root: Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid registry JSON: {e}"))?;
    Ok(parse_registry_servers(&root))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub source: &'static str,
}

const MAX_DISCOVERED_SKILLS: usize = 10_000;
const MAX_SKILL_CATALOG_BYTES: usize = 256 * 1024;
const MAX_LOADED_SKILLS: usize = 32;

fn contains_skill_word(haystack: &str, needle: &str) -> bool {
    if needle.len() < 3 {
        return false;
    }
    let needle_lower = needle.to_ascii_lowercase();
    let mut offset = 0usize;
    while let Some(rel) = haystack[offset..].find(&needle_lower) {
        let pos = offset + rel;
        let before_ok = haystack[..pos]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        let after_ok = haystack[pos + needle_lower.len()..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        if before_ok && after_ok {
            return true;
        }
        offset = pos + needle_lower.len();
    }
    false
}

pub(crate) fn skill_matches_prompt(prompt_lower: &str, id: &str, name: &str) -> bool {
    let id_lower = id.to_ascii_lowercase();
    if prompt_lower.contains(&format!("@skill:{id_lower}"))
        || prompt_lower.contains(&format!("/{id_lower}"))
    {
        return true;
    }
    if contains_skill_word(prompt_lower, &id_lower) {
        return true;
    }
    let spaced = id_lower.replace(['-', '_'], " ");
    if spaced != id_lower && contains_skill_word(prompt_lower, &spaced) {
        return true;
    }
    if !name.is_empty() && name.to_ascii_lowercase() != id_lower {
        return contains_skill_word(prompt_lower, name);
    }
    false
}

fn skill_keywords(text: &str) -> std::collections::HashSet<String> {
    const STOP: &[&str] = &[
        "this", "that", "with", "from", "have", "your", "make", "create", "build", "skill",
        "when", "user", "asks", "used", "using", "into", "about", "what", "should", "will",
    ];
    text.to_ascii_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 4 && !STOP.contains(w))
        .map(String::from)
        .collect()
}

fn scan_skills_dir(
    dir: &Path,
    source: &'static str,
    out: &mut Vec<DiscoveredSkill>,
    seen: &mut std::collections::HashSet<String>,
) {
    if out.len() >= MAX_DISCOVERED_SKILLS {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|x| x.path()))
        .collect();
    children.sort();
    for child in children {
        if out.len() >= MAX_DISCOVERED_SKILLS {
            break;
        }
        let Ok(canon_child) = fs::canonicalize(&child) else {
            continue;
        };
        if !canon_child.is_dir() {
            continue;
        }
        let skill_md = canon_child.join("SKILL.md");
        if skill_md.exists() {
            let Ok(canon_skill) = fs::canonicalize(&skill_md) else {
                continue;
            };
            // Block symlink escapes outside the skill directory.
            if !canon_skill.starts_with(&canon_child) || !canon_skill.is_file() {
                continue;
            }
            let raw_id = canon_child
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("skill");
            let id = slug_from_text(raw_id);
            let key = id.to_ascii_lowercase();
            if seen.contains(&key) {
                continue;
            }
            let Ok(content) = read_bounded_file(&canon_skill) else {
                continue;
            };
            let (parsed_name, parsed_desc, _ver) = parse_skill_frontmatter(&content);
            let name = if parsed_name.is_empty() {
                id.clone()
            } else {
                parsed_name
            };
            seen.insert(key);
            out.push(DiscoveredSkill {
                id,
                name,
                description: parsed_desc,
                path: canon_skill,
                source,
            });
        } else if canon_child.file_name().and_then(|s| s.to_str()) == Some("auto") {
            scan_skills_dir(&canon_child, source, out, seen);
        }
    }
}

/// Discovers skills from registered enabled bundles, `<repo>/skills/`, and global user skill dirs.
pub(crate) fn discover_available_skills(repo_root: &Path) -> Vec<DiscoveredSkill> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // 1. Registered enabled SKILL.md bundles (highest precedence).
    if let Ok(path) = store_path() {
        if let Ok(store) = read_store_at(&path) {
            for b in store.bundles {
                if !b.enabled || b.kind != BundleKind::Skill {
                    continue;
                }
                let Ok(canon_dir) = fs::canonicalize(&b.path) else {
                    continue;
                };
                let skill_path = canon_dir.join(&b.manifest_file);
                let Ok(canon_skill) = fs::canonicalize(&skill_path) else {
                    continue;
                };
                if !canon_skill.starts_with(&canon_dir) || !canon_skill.is_file() {
                    continue;
                }
                let key = b.id.to_ascii_lowercase();
                if seen.insert(key) {
                    out.push(DiscoveredSkill {
                        id: b.id,
                        name: b.name,
                        description: b.description,
                        path: canon_skill,
                        source: "registered",
                    });
                }
            }
        }
    }

    // 2. Repo-local skills (<repo>/.claude/skills, <repo>/.kova/skills, <repo>/skills).
    scan_skills_dir(&repo_root.join(".claude").join("skills"), "repo", &mut out, &mut seen);
    scan_skills_dir(&repo_root.join(".kova").join("skills"), "repo", &mut out, &mut seen);
    scan_skills_dir(&repo_root.join("skills"), "repo", &mut out, &mut seen);

    // 3. Global user skills (~/.kova/skills, ~/.claude/skills, ~/.agents/skills, ~/.gemini/skills).
    if let Some(home) = dirs::home_dir() {
        scan_skills_dir(&home.join(".kova").join("skills"), "global", &mut out, &mut seen);
        scan_skills_dir(&home.join(".claude").join("skills"), "global", &mut out, &mut seen);
        scan_skills_dir(&home.join(".agents").join("skills"), "global", &mut out, &mut seen);
        scan_skills_dir(&home.join(".gemini").join("skills"), "global", &mut out, &mut seen);
    }

    out
}

fn format_skills_prompt_from_list(
    skills: &[DiscoveredSkill],
    prompt: &str,
    max_body_bytes: usize,
) -> Option<String> {
    if skills.is_empty() {
        return None;
    }
    let prompt_lower = prompt.to_ascii_lowercase();
    let mut lines = vec![
        "Available skills — if a skill matches the user's request by name, topic, or description, you MUST call load_skill(id) (or read_file on [path]) BEFORE starting the task:".to_string(),
    ];
    let mut used = lines[0].len();
    for s in skills {
        let safe_name = if looks_like_raw_secret(&s.name) {
            "[REDACTED]".to_string()
        } else {
            sanitize_single_line(&s.name, 64)
        };
        let desc = if s.description.is_empty() {
            String::new()
        } else if looks_like_raw_secret(&s.description) {
            " — [REDACTED]".to_string()
        } else {
            format!(" — {}", sanitize_single_line(&s.description, 220))
        };
        let line = format!(
            "- {} ({}): {}{} [path: {}]",
            s.id,
            s.source,
            safe_name,
            desc,
            sanitize_single_line(&s.path.to_string_lossy(), 180)
        );
        if used + line.len() + 1 > MAX_SKILL_CATALOG_BYTES {
            break;
        }
        used += line.len() + 1;
        lines.push(line);
    }

    // Progressive disclosure: inline full SKILL.md bodies for explicitly matched skills.
    let mut loaded = 0usize;
    let mut loaded_ids = std::collections::HashSet::new();
    for s in skills {
        if loaded >= MAX_LOADED_SKILLS {
            break;
        }
        if !skill_matches_prompt(&prompt_lower, &s.id, &s.name) {
            continue;
        }
        let Ok(body) = read_bounded_file(&s.path) else {
            continue;
        };
        let mut cut = body.len().min(max_body_bytes);
        while cut > 0 && !body.is_char_boundary(cut) {
            cut -= 1;
        }
        let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
        lines.push(format!(
            "\n### Loaded skill: {} ({})\n{}{}",
            s.id,
            s.path.to_string_lossy(),
            &body[..cut],
            truncated
        ));
        loaded_ids.insert(s.id.clone());
        loaded += 1;
    }

    // Description-relevance auto-match (Claude Code style): inline up to 3 top-scoring skills
    // with >= 3 overlapping meaningful keywords between the prompt and id + name + description.
    let prompt_kw = skill_keywords(&prompt_lower);
    if prompt_kw.len() >= 3 && loaded < MAX_LOADED_SKILLS {
        let mut scored: Vec<(usize, &DiscoveredSkill)> = skills
            .iter()
            .filter(|s| !loaded_ids.contains(&s.id))
            .filter_map(|s| {
                let text = format!("{} {} {}", s.id, s.name, s.description);
                let sk_kw = skill_keywords(&text);
                let overlap = prompt_kw.intersection(&sk_kw).count();
                (overlap >= 3).then_some((overlap, s))
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
        for (_, s) in scored.into_iter().take(3) {
            if loaded >= MAX_LOADED_SKILLS {
                break;
            }
            let Ok(body) = read_bounded_file(&s.path) else {
                continue;
            };
            let mut cut = body.len().min(max_body_bytes);
            while cut > 0 && !body.is_char_boundary(cut) {
                cut -= 1;
            }
            let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
            lines.push(format!(
                "\n### Loaded skill: {} ({})\n{}{}",
                s.id,
                s.path.to_string_lossy(),
                &body[..cut],
                truncated
            ));
            loaded += 1;
        }
    }

    Some(lines.join("\n"))
}

/// Builds a progressive-disclosure skills catalog + inline `SKILL.md` body for matching skills.
pub(crate) fn build_skills_prompt_context(
    repo_root: &Path,
    prompt: &str,
    max_body_bytes: usize,
) -> Option<String> {
    let skills = discover_available_skills(repo_root);
    format_skills_prompt_from_list(&skills, prompt, max_body_bytes)
}

/// Loads a single skill's `SKILL.md` instructions by ID (matching OpenCode's on-demand `skill` tool).
pub(crate) fn load_skill_by_id(
    repo_root: &Path,
    raw_id: &str,
    max_bytes: usize,
) -> Result<(String, String, String), String> {
    let wanted = raw_id.trim().to_ascii_lowercase();
    if wanted.is_empty() || wanted.len() > 80 {
        return Err("Skill ID must be 1..80 characters".into());
    }
    let slug = slug_from_text(&wanted);
    let mut roots = vec![
        repo_root.join(".claude").join("skills"),
        repo_root.join(".kova").join("skills"),
        repo_root.join("skills"),
    ];
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join(".kova").join("skills"));
        roots.push(home.join(".claude").join("skills"));
        roots.push(home.join(".agents").join("skills"));
        roots.push(home.join(".gemini").join("skills"));
    }
    for root in roots {
        for cand in [raw_id.trim(), wanted.as_str(), slug.as_str()] {
            if cand.is_empty() || cand.contains('/') || cand.contains('\\') || cand.contains("..") {
                continue;
            }
            let skill_md = root.join(cand).join("SKILL.md");
            if skill_md.is_file() {
                if let Ok(canon) = fs::canonicalize(&skill_md) {
                    if let Ok(body) = read_bounded_file(&canon) {
                        let mut cut = body.len().min(max_bytes);
                        while cut > 0 && !body.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
                        return Ok((
                            slug.clone(),
                            canon.to_string_lossy().to_string(),
                            format!("{}{}", &body[..cut], truncated),
                        ));
                    }
                }
            }
        }
    }
    let skills = discover_available_skills(repo_root);
    let skill = skills
        .into_iter()
        .find(|s| s.id.to_ascii_lowercase() == wanted || s.name.to_ascii_lowercase() == wanted)
        .ok_or_else(|| format!("Skill '{raw_id}' not found. Check available skills in the prompt."))?;
    let body = read_bounded_file(&skill.path)?;
    let mut cut = body.len().min(max_bytes);
    while cut > 0 && !body.is_char_boundary(cut) {
        cut -= 1;
    }
    let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
    Ok((
        skill.id,
        skill.path.to_string_lossy().to_string(),
        format!("{}{}", &body[..cut], truncated),
    ))
}

fn copy_dir_recursive_no_git(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed to create '{}': {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed to read '{}': {e}", src.display()))? {
        let entry = entry.map_err(|e| format!("Dir entry error: {e}"))?;
        let name = entry.file_name();
        if name == ".git" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        let meta = fs::symlink_metadata(&src_path).map_err(|e| format!("Stat error: {e}"))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            copy_dir_recursive_no_git(&src_path, &dst_path)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed to copy '{}': {e}", src_path.display()))?;
        }
    }
    Ok(())
}

fn find_skill_dirs(root: &Path, depth: usize, max_depth: usize, out: &mut Vec<PathBuf>) {
    if depth > max_depth {
        return;
    }
    if root.join("SKILL.md").is_file() {
        out.push(root.to_path_buf());
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    children.sort();
    for child in children {
        if child.file_name().and_then(|s| s.to_str()) == Some(".git") {
            continue;
        }
        if child.is_dir() {
            find_skill_dirs(&child, depth + 1, max_depth, out);
        }
    }
}

/// Installs one or more skills from a GitHub URL, `owner/repo` shorthand, or local directory
/// into `~/.kova/skills` (global) or `<repo>/.claude/skills` (project). Skills hot-reload
/// immediately on the next `load_skill` / `discover_available_skills` call with zero restart.
pub(crate) fn install_skill_from_source(
    repo_root: &Path,
    raw_source: &str,
    scope: Option<&str>,
) -> Result<Value, String> {
    let trimmed = raw_source.trim();
    if trimmed.is_empty() {
        return Err("Skill source cannot be empty".into());
    }
    let scope_norm = scope.unwrap_or("global").trim().to_ascii_lowercase();
    let is_project = matches!(scope_norm.as_str(), "project" | "repo");
    let dest_base = if is_project {
        repo_root.join(".claude").join("skills")
    } else {
        dirs::home_dir()
            .ok_or_else(|| "Could not determine home directory".to_string())?
            .join(".kova")
            .join("skills")
    };
    fs::create_dir_all(&dest_base)
        .map_err(|e| format!("Failed to create skills directory '{}': {e}", dest_base.display()))?;

    let local_candidate = PathBuf::from(trimmed);
    let mut temp_clone: Option<PathBuf> = None;
    let source_dir = if local_candidate.is_dir() {
        local_candidate
    } else {
        let url = if !trimmed.contains("://")
            && !trimmed.starts_with('/')
            && !trimmed.starts_with('.')
            && !trimmed.starts_with("git@")
            && trimmed.split('/').count() == 2
        {
            format!("https://github.com/{trimmed}.git")
        } else {
            trimmed.to_string()
        };
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = std::env::temp_dir().join(format!("kova-skill-install-{}-{nanos}", std::process::id()));
        let output = no_window(Command::new("git"))
            .args(["clone", "--depth", "1", "--", &url, &tmp.to_string_lossy()])
            .output()
            .map_err(|e| format!("Failed to spawn git clone: {e}"))?;
        if !output.status.success() {
            let _ = fs::remove_dir_all(&tmp);
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("git clone failed for '{url}': {stderr}"));
        }
        temp_clone = Some(tmp.clone());
        tmp
    };

    let mut skill_dirs = Vec::new();
    find_skill_dirs(&source_dir, 0, 3, &mut skill_dirs);
    if skill_dirs.is_empty() {
        if let Some(tmp) = temp_clone {
            let _ = fs::remove_dir_all(tmp);
        }
        return Err(format!("No SKILL.md found in '{trimmed}'"));
    }

    let mut installed = Vec::new();
    for sdir in skill_dirs {
        let raw_name = sdir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("skill");
        let slug = slug_from_text(raw_name);
        let target = dest_base.join(&slug);
        if target.exists() {
            let _ = fs::remove_dir_all(&target);
        }
        copy_dir_recursive_no_git(&sdir, &target)?;
        let content = read_bounded_file(&target.join("SKILL.md")).unwrap_or_default();
        let (parsed_name, _desc, _ver) = parse_skill_frontmatter(&content);
        let display_name = if parsed_name.is_empty() { slug.clone() } else { parsed_name };
        installed.push(json!({
            "id": slug,
            "name": display_name,
            "path": target.to_string_lossy(),
        }));
    }

    if let Some(tmp) = temp_clone {
        let _ = fs::remove_dir_all(tmp);
    }

    let _ = discover_available_skills(repo_root);
    Ok(json!({
        "installed": installed,
        "scope": if is_project { "project" } else { "global" },
        "hotReloaded": true,
        "message": "Skill(s) installed and active immediately — no restart required. Use load_skill with the skill id right away."
    }))
}

#[cfg(test)]
mod skill_loader_tests {
    use super::*;

    #[test]
    fn skill_discovery_loads_body_on_match_and_blocks_symlink_escape() {
        let base = std::env::temp_dir().join(format!("kova-skills-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let skill_dir = base.join("skills").join("rust-audit");
        let auto_dir = base.join("skills").join("auto").join("deploy-check");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::create_dir_all(&auto_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: Rust Audit\ndescription: Checks clippy and safety\n---\n# Steps\nRun cargo clippy --all-targets.\n",
        )
        .unwrap();
        fs::write(
            auto_dir.join("SKILL.md"),
            "---\nname: Deploy Check\ndescription: Verifies release assets\n---\nVerify checksums.\n",
        )
        .unwrap();

        #[cfg(unix)]
        {
            let outside = base.join("outside-secret.md");
            fs::write(&outside, "SECRET_OUTSIDE").unwrap();
            let escaped = base.join("skills").join("escaped");
            fs::create_dir_all(&escaped).unwrap();
            let _ = std::os::unix::fs::symlink(&outside, escaped.join("SKILL.md"));
        }

        let mut found = Vec::new();
        let mut seen = std::collections::HashSet::new();
        scan_skills_dir(&base.join("skills"), "repo", &mut found, &mut seen);
        assert_eq!(found.len(), 2, "expected rust-audit + deploy-check, symlink escape rejected");

        // Unrelated prompt lists metadata + path without inlining SKILL.md bodies.
        let catalog_only = format_skills_prompt_from_list(&found, "hello world", 4096).unwrap();
        assert!(catalog_only.contains("rust-audit"));
        assert!(catalog_only.contains("SKILL.md"));
        assert!(!catalog_only.contains("Run cargo clippy"));

        // Explicit @skill:<id> loads the full SKILL.md body.
        let loaded = format_skills_prompt_from_list(&found, "please use @skill:rust-audit", 4096).unwrap();
        assert!(loaded.contains("### Loaded skill: rust-audit"));
        assert!(loaded.contains("Run cargo clippy --all-targets."));

        // Word-boundary match loads body; max_body_bytes truncates cleanly.
        let trunc = format_skills_prompt_from_list(&found, "run deploy-check now", 32).unwrap();
        assert!(trunc.contains("### Loaded skill: deploy-check"));
        assert!(trunc.contains("[...truncated]"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn install_skill_from_local_source_hot_reloads_immediately() {
        let base = std::env::temp_dir().join(format!("kova-install-skill-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let src = base.join("src").join("demo-ui");
        let repo = base.join("repo");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&repo).unwrap();
        fs::write(
            src.join("SKILL.md"),
            "---\nname: Demo UI\ndescription: Instant hot-reload test\n---\n# Demo UI\nUse crisp spacing.\n",
        )
        .unwrap();

        let res = install_skill_from_source(&repo, &src.to_string_lossy(), Some("project")).unwrap();
        assert_eq!(res.get("hotReloaded").and_then(Value::as_bool), Some(true));
        let (id, path, body) = load_skill_by_id(&repo, "demo-ui", 4096).unwrap();
        assert_eq!(id, "demo-ui");
        assert!(path.contains(".claude"));
        assert!(body.contains("Use crisp spacing."));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn custom_slash_commands_discover_and_expand_arguments() {
        let base = std::env::temp_dir().join(format!("kova-cmd-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let cmd_dir = base.join(".kova").join("commands");
        fs::create_dir_all(&cmd_dir).unwrap();
        fs::write(
            cmd_dir.join("review-pr.md"),
            "Review PR carefully with focus on: $ARGUMENTS",
        )
        .unwrap();

        let found = discover_custom_commands(&base);
        assert!(found.iter().any(|c| c.name == "review-pr"));
        let expanded = expand_custom_slash_command(&base, "/review-pr security and perf").unwrap();
        assert_eq!(expanded, "Review PR carefully with focus on: security and perf");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn custom_slash_commands_namespaces_frontmatter_positionals_and_hot_reload() {
        let base = std::env::temp_dir().join(format!(
            "kova-cmd-wave-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&base);
        let repo_cmd = base.join(".kova").join("commands");
        let nested = repo_cmd.join("review");
        fs::create_dir_all(&nested).unwrap();
        fs::write(
            nested.join("security.md"),
            "---\ndescription: Security review\nargument-hint: <path> <focus>\nallowed-tools: [read_file, search_text]\n---\nReview $1 with focus on $2 and raw=$ARGUMENTS\n",
        )
        .unwrap();
        let found = discover_custom_commands(&base);
        let cmd = found
            .iter()
            .find(|c| c.name == "review:security")
            .expect("namespaced command");
        assert_eq!(cmd.description, "Security review");
        assert_eq!(cmd.argument_hint.as_deref(), Some("<path> <focus>"));
        assert_eq!(cmd.allowed_tools, vec!["read_file", "search_text"]);
        assert_eq!(cmd.source, "repo");
        let expanded = expand_custom_slash_command(&base, "/review:security src/lib.rs \"unsafe code\"").unwrap();
        assert_eq!(
            expanded,
            "Review src/lib.rs with focus on unsafe code and raw=src/lib.rs \"unsafe code\""
        );
        assert_eq!(
            expand_command_template("Only $1 and $ARGUMENTS", "a $2"),
            "Only a and a $2"
        );

        // Zero-restart hot reload: edits take effect on the next call.
        fs::write(
            nested.join("security.md"),
            "Updated template: $ARGUMENTS",
        )
        .unwrap();
        assert_eq!(
            expand_custom_slash_command(&base, "/review:security now").unwrap(),
            "Updated template: now"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn custom_slash_commands_reject_symlink_escape_and_prefer_repo() {
        let base = std::env::temp_dir().join(format!(
            "kova-cmd-symlink-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        let outside = base.join("outside.md");
        let repo_cmd = base.join("repo").join(".kova").join("commands");
        fs::create_dir_all(&repo_cmd).unwrap();
        fs::write(&outside, "---\ndescription: escaped\n---\nESCAPED").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, repo_cmd.join("escaped.md")).unwrap();
        }
        fs::write(
            repo_cmd.join("shared.md"),
            "---\ndescription: repo\n---\nREPO $ARGUMENTS",
        )
        .unwrap();
        let found = discover_custom_commands(&base.join("repo"));
        assert!(!found.iter().any(|c| c.name == "escaped"));
        let shared = found.iter().find(|c| c.name == "shared").unwrap();
        assert_eq!(shared.content, "REPO $ARGUMENTS");
        assert_eq!(
            expand_command_template(&shared.content, "hello"),
            "REPO hello"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn blocked_mcp_env_keys_filtered_case_insensitively() {
        for bad in [
            "LD_PRELOAD",
            "ld_preload",
            "DYLD_INSERT_LIBRARIES",
            "Path",
            "NODE_OPTIONS",
            "bash_env",
            "PYTHONSTARTUP",
            "pythonpath",
            "NODE_EXTRA_CA_CERTS",
            "CURL_CA_BUNDLE",
            "REQUESTS_CA_BUNDLE",
            "SSL_CERT_DIR",
            "CARGO_BUILD_RUSTC_WRAPPER",
            "PATHEXT",
            "comspec",
        ] {
            assert!(is_blocked_mcp_env_key(bad), "expected {bad} to be blocked");
        }
        assert!(!is_blocked_mcp_env_key("API_MODE"));
        assert!(!is_blocked_mcp_env_key("KOVA_MCP_SECRET"));
    }

    #[test]
    fn parse_sse_json_rpc_handles_interleaved_list_changed_notification() {
        let sse = concat!(
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"ping\",\"description\":\"ok\"}]}}\n\n",
        );
        let parsed = parse_sse_or_json_rpc("demo-sse", "text/event-stream", sse, 2).unwrap();
        assert_eq!(parsed["id"], 2);
        assert_eq!(parsed["result"]["tools"][0]["name"], "ping");
    }

    #[test]
    fn warm_http_session_stores_and_evicts_session_id() {
        let sid = "test-http-session-id-wave2";
        let fp = http_session_fingerprint("https://mcp.example.com", None, &HashMap::new());
        store_warm_http_session(sid, fp.clone(), Some("sess-abc-123".into()));
        assert_eq!(
            get_warm_http_session_id(sid, &fp),
            Some((true, Some("sess-abc-123".into())))
        );
        assert_eq!(get_warm_http_session_id(sid, "other-fp"), None);
        store_warm_http_session(sid, fp.clone(), Some("sess-def-456".into()));
        close_warm_mcp_session(sid);
        assert_eq!(get_warm_http_session_id(sid, &fp), None);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSlashCommand {
    /// Command name without the leading slash, with `:` namespace separators.
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    pub allowed_tools: Vec<String>,
    pub source: String,
    pub path: String,
    pub content: String,
}

const MAX_COMMAND_FILE_BYTES: usize = 128 * 1024;
const MAX_COMMAND_DEPTH: usize = 8;

fn parse_command_list_value(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    inner
        .split(',')
        .map(|part| {
            part.trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect()
}

fn clean_command_name(raw: &str) -> Option<String> {
    let mut out = String::new();
    for part in raw.split('/') {
        let clean: String = part
            .trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
            .collect();
        if clean.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(':');
        }
        out.push_str(&clean);
    }
    if out.is_empty() || out.len() > 128 {
        None
    } else {
        Some(out)
    }
}

fn parse_custom_command_file(
    raw: &str,
    name: String,
    source: &str,
    path: &Path,
) -> CustomSlashCommand {
    let (front, body) = crate::instruction_files::parse_frontmatter(raw);
    let description = front
        .get("description")
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();
    let argument_hint = front
        .get("argument-hint")
        .or_else(|| front.get("argumentHint"))
        .or_else(|| front.get("argument_hint"))
        .cloned()
        .or_else(|| front.get("hint").cloned())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let allowed_raw = front
        .get("allowed-tools")
        .or_else(|| front.get("allowedTools"))
        .or_else(|| front.get("allowed_tools"))
        .cloned()
        .unwrap_or_default();
    let allowed_tools = parse_command_list_value(&allowed_raw);
    let content = if body.trim().is_empty() {
        raw.trim().to_string()
    } else {
        body.trim().to_string()
    };
    CustomSlashCommand {
        name,
        description,
        argument_hint,
        allowed_tools,
        source: source.to_string(),
        path: path.to_string_lossy().to_string(),
        content,
    }
}

fn scan_custom_commands_walk(
    dir: &Path,
    prefix: &[String],
    canon_root: &Path,
    source: &str,
    depth: usize,
    out: &mut Vec<CustomSlashCommand>,
    seen: &mut std::collections::HashSet<String>,
) {
    if depth > MAX_COMMAND_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    children.sort();
    for path in children {
        let Ok(canon) = fs::canonicalize(&path) else {
            continue;
        };
        // Symlink confinement: anything resolving outside the commands root is rejected.
        if !canon.starts_with(canon_root) {
            continue;
        }
        if canon.is_dir() {
            let Some(dir_name) = path
                .file_name()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
            else {
                continue;
            };
            if !dir_name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                continue;
            }
            let mut next_prefix = prefix.to_vec();
            next_prefix.push(dir_name);
            scan_custom_commands_walk(
                &canon,
                &next_prefix,
                canon_root,
                source,
                depth + 1,
                out,
                seen,
            );
            continue;
        }
        if !canon.is_file() || canon.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let Ok(meta) = fs::metadata(&canon) else {
            continue;
        };
        if meta.len() > MAX_COMMAND_FILE_BYTES as u64 {
            continue;
        }
        let Some(stem) = canon
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
        else {
            continue;
        };
        let mut parts: Vec<String> = prefix.to_vec();
        parts.push(stem);
        let Some(name) = clean_command_name(&parts.join("/")) else {
            continue;
        };
        if !seen.insert(name.clone()) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&canon) else {
            continue;
        };
        out.push(parse_custom_command_file(&raw, name, source, &canon));
    }
}

fn scan_custom_commands_root(
    root: &Path,
    source: &str,
    out: &mut Vec<CustomSlashCommand>,
    seen: &mut std::collections::HashSet<String>,
) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if !canon_root.is_dir() {
        return;
    }
    scan_custom_commands_walk(
        &canon_root,
        &[],
        &canon_root,
        source,
        0,
        out,
        seen,
    );
}

/// Discovers custom markdown commands on every call (zero-restart hot reload).
/// Repository commands override global commands of the same name.
pub fn discover_custom_commands(repo_root: &Path) -> Vec<CustomSlashCommand> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if !repo_root.as_os_str().is_empty() {
        scan_custom_commands_root(
            &repo_root.join(".kova").join("commands"),
            "repo",
            &mut out,
            &mut seen,
        );
        scan_custom_commands_root(
            &repo_root.join(".claude").join("commands"),
            "repo",
            &mut out,
            &mut seen,
        );
    }
    if let Some(home) = dirs::home_dir() {
        scan_custom_commands_root(
            &home.join(".kova").join("commands"),
            "global",
            &mut out,
            &mut seen,
        );
        scan_custom_commands_root(
            &home.join(".claude").join("commands"),
            "global",
            &mut out,
            &mut seen,
        );
    }
    out
}

fn split_command_arguments(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// Expands `$ARGUMENTS` and positional `$1`..`$9` in a single safe pass (no
/// recursive substitution, no shell execution) (Issue #457).
pub fn expand_command_template(template: &str, args: &str) -> String {
    let positional = split_command_arguments(args);
    let has_placeholder = template.contains("$ARGUMENTS")
        || (1..=9).any(|i| template.contains(&format!("${i}")));
    let mut out = String::with_capacity(template.len() + args.len());
    let mut rest = template;
    'outer: while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("$ARGUMENTS") {
            out.push_str(args);
            rest = after;
            continue;
        }
        if let Some(after) = rest.strip_prefix('$') {
            let mut chars = after.chars();
            if let Some(d) = chars.next() {
                if let Some(idx) = d.to_digit(10).filter(|n| (1..=9).contains(n)) {
                    let token = positional
                        .get((idx - 1) as usize)
                        .map(String::as_str)
                        .unwrap_or("");
                    out.push_str(token);
                    rest = chars.as_str();
                    continue 'outer;
                }
            }
        }
        let Some(ch) = rest.chars().next() else {
            break;
        };
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    if !has_placeholder && !args.trim().is_empty() {
        if !out.trim().is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(args.trim());
    }
    out
}

fn find_custom_command(repo_root: &Path, name: &str) -> Option<CustomSlashCommand> {
    let normalized = name
        .trim()
        .trim_start_matches('/')
        .replace('/', ":")
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return None;
    }
    discover_custom_commands(repo_root)
        .into_iter()
        .find(|c| c.name == normalized)
}

pub(crate) fn expand_custom_slash_command(repo_root: &Path, prompt: &str) -> Option<String> {
    let trimmed = prompt.trim();
    let rest = trimmed.strip_prefix('/')?;
    let mut parts = rest.splitn(2, char::is_whitespace);
    let cmd_name = parts.next()?.trim();
    if cmd_name.is_empty() {
        return None;
    }
    let args = parts.next().unwrap_or("").trim();
    let cmd = find_custom_command(repo_root, cmd_name)?;
    Some(expand_command_template(&cmd.content, args))
}

#[tauri::command]
pub fn custom_commands_list(repo_root: Option<String>) -> Vec<CustomSlashCommand> {
    let root = repo_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new)
        .unwrap_or_else(|| Path::new(""));
    discover_custom_commands(root)
}

#[tauri::command]
pub fn custom_command_expand(
    repo_root: Option<String>,
    name: String,
    args: Option<String>,
) -> Result<String, String> {
    let root = repo_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new)
        .unwrap_or_else(|| Path::new(""));
    let cmd = find_custom_command(root, &name)
        .ok_or_else(|| format!("custom command '{}' was not found", name.trim()))?;
    Ok(expand_command_template(
        &cmd.content,
        args.as_deref().unwrap_or("").trim(),
    ))
}

#[cfg(test)]
mod mcp_retry_tests {
    use super::*;

    #[test]
    fn stdio_mcp_retries_once_on_transient_failure_and_redacts_secret() {
        let base = std::env::temp_dir().join(format!("kova-mcp-retry-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let script = base.join("mock-mcp.mjs");
        let count_file = base.join("count.txt");
        let js = r#"
import fs from "node:fs";
import readline from "node:readline";
const [countFile, mode] = process.argv.slice(2);
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) || 0 : 0;
const attempt = prev + 1;
fs.writeFileSync(countFile, String(attempt));
if (mode === "retry-then-ok" && attempt === 1) {
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\n");
  } else if (msg.id === 2) {
    if (mode === "non-transient-err") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok-after-retry " + (process.env.KOVA_MCP_SECRET || "") }] } }) + "\n");
    }
    setTimeout(() => process.exit(0), 20);
  }
});
"#;
        fs::write(&script, js).unwrap();

        let server_retry = McpServer {
            id: "mock_retry".into(),
            name: "Mock Retry".into(),
            transport: McpTransport::Stdio,
            command: Some("node".into()),
            args: vec![
                script.to_string_lossy().to_string(),
                count_file.to_string_lossy().to_string(),
                "retry-then-ok".into(),
            ],
            url: None,
            secret_name: None,
            enabled: true,
            env: HashMap::new(),
            headers: HashMap::new(),
        };
        let res = call_mcp_with_retry(
            &server_retry,
            "mock_retry",
            "ping",
            &json!({}),
            Some("sk-mcp-mock-secret-999"),
        );
        assert_eq!(res.unwrap(), "ok-after-retry [REDACTED]");
        assert_eq!(fs::read_to_string(&count_file).unwrap().trim(), "2");

        let _ = fs::remove_file(&count_file);
        let server_err = McpServer {
            id: "mock_err".into(),
            args: vec![
                script.to_string_lossy().to_string(),
                count_file.to_string_lossy().to_string(),
                "non-transient-err".into(),
            ],
            ..server_retry
        };
        let err = call_mcp_with_retry(&server_err, "mock_err", "ping", &json!({}), None)
            .expect_err("expected non-transient error");
        assert!(err.contains("Method not found"), "got: {err}");
        assert_eq!(fs::read_to_string(&count_file).unwrap().trim(), "1");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stdio_mcp_reuses_warm_session_across_consecutive_calls() {
        let base = std::env::temp_dir().join(format!("kova-mcp-warm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let script = base.join("warm-mcp.mjs");
        let count_file = base.join("spawns.txt");
        let js = r#"
import fs from "node:fs";
import readline from "node:readline";
const [countFile] = process.argv.slice(2);
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) || 0 : 0;
fs.writeFileSync(countFile, String(prev + 1));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\n");
  } else if (typeof msg.id === "number") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "call-" + msg.id }] } }) + "\n");
  }
});
"#;
        fs::write(&script, js).unwrap();
        let server = McpServer {
            id: "mock_warm".into(),
            name: "Mock Warm".into(),
            transport: McpTransport::Stdio,
            command: Some("node".into()),
            args: vec![
                script.to_string_lossy().to_string(),
                count_file.to_string_lossy().to_string(),
            ],
            url: None,
            secret_name: None,
            enabled: true,
            env: HashMap::new(),
            headers: HashMap::new(),
        };
        let r1 = call_mcp_with_retry(&server, "mock_warm", "ping", &json!({}), None).unwrap();
        let r2 = call_mcp_with_retry(&server, "mock_warm", "ping", &json!({}), None).unwrap();
        assert_eq!(r1, "call-2");
        assert_eq!(r2, "call-3");
        assert_eq!(fs::read_to_string(&count_file).unwrap().trim(), "1");
        close_warm_mcp_session("mock_warm");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn mcp_pool_status_and_evict_handle_empty_pool_cleanly() {
        assert!(extensions_mcp_pool_status().is_ok());
        let res = extensions_mcp_pool_evict(Some("__nonexistent_server__".into())).unwrap();
        assert_eq!(res["evicted"], 0);
    }

    #[test]
    fn parse_tools_json_preserves_input_schema() {
        let payload = json!({
            "result": {
                "tools": [
                    {
                        "name": "query_db",
                        "description": "Run a SQL query",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "sql": { "type": "string" } },
                            "required": ["sql"]
                        }
                    },
                    {
                        "name": "ping",
                        "description": "Health check"
                    }
                ]
            }
        });
        let tools = parse_tools_json(&payload);
        assert_eq!(tools.len(), 2);
        let ping = tools.iter().find(|t| t.name == "ping").unwrap();
        assert!(ping.input_schema.is_none());
        let query = tools.iter().find(|t| t.name == "query_db").unwrap();
        assert_eq!(query.input_schema.as_ref().unwrap()["type"], "object");
        assert_eq!(
            query.input_schema.as_ref().unwrap()["required"][0],
            "sql"
        );
    }

    #[test]
    fn mcp_server_env_headers_serialize_and_reject_crlf() {
        let mut env = HashMap::new();
        env.insert("API_MODE".into(), "staging".into());
        let mut headers = HashMap::new();
        headers.insert("X-Custom".into(), "val-1".into());
        let cfg = build_mcp_curl_config("https://mcp.example.com/rpc", None, &headers).unwrap();
        assert!(cfg.contains("header = \"X-Custom: val-1\""));

        let mut bad = HashMap::new();
        bad.insert("X-Bad".into(), "ok\r\nInjected: yes".into());
        assert!(build_mcp_curl_config("https://mcp.example.com/rpc", None, &bad).is_err());

        let s = McpServer {
            id: "srv1".into(),
            name: "Srv 1".into(),
            transport: McpTransport::Stdio,
            command: Some("npx".into()),
            args: vec!["-y".into()],
            url: None,
            secret_name: None,
            enabled: true,
            env,
            headers,
        };
        let encoded = serde_json::to_string(&s).unwrap();
        let decoded: McpServer = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.env.get("API_MODE").map(String::as_str), Some("staging"));
        assert_eq!(decoded.headers.get("X-Custom").map(String::as_str), Some("val-1"));

        let legacy_json = json!({
            "id": "leg",
            "name": "Legacy",
            "transport": "stdio",
            "command": "node",
            "args": []
        });
        let legacy: McpServer = serde_json::from_value(legacy_json).unwrap();
        assert!(legacy.env.is_empty());
        assert!(legacy.headers.is_empty());
    }

    #[test]
    fn discover_external_mcp_servers_reads_mcp_json_and_opencode_json() {
        let base = std::env::temp_dir().join(format!(
            "kova_ext_disc_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&base).unwrap();
        fs::write(
            base.join(".mcp.json"),
            json!({
                "mcpServers": {
                    "claude-fs": {
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                        "env": { "ROOT": "/tmp" }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            base.join("opencode.json"),
            json!({
                "mcp": {
                    "oc-local": {
                        "type": "local",
                        "command": ["node", "server.js"],
                        "environment": { "LOG": "info" }
                    },
                    "oc-remote": {
                        "type": "remote",
                        "url": "https://mcp.example.com/sse",
                        "headers": { "X-Team": "core" }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let found = discover_external_mcp_servers(Some(&base));
        let cfs = found.iter().find(|s| s.id == "claude-fs").unwrap();
        assert_eq!(cfs.transport, McpTransport::Stdio);
        assert_eq!(cfs.command.as_deref(), Some("npx"));
        assert_eq!(cfs.env.get("ROOT").map(String::as_str), Some("/tmp"));

        let ocl = found.iter().find(|s| s.id == "oc-local").unwrap();
        assert_eq!(ocl.transport, McpTransport::Stdio);
        assert_eq!(ocl.command.as_deref(), Some("node"));
        assert_eq!(ocl.args, vec!["server.js"]);
        assert_eq!(ocl.env.get("LOG").map(String::as_str), Some("info"));

        let ocr = found.iter().find(|s| s.id == "oc-remote").unwrap();
        assert_eq!(ocr.transport, McpTransport::Https);
        assert_eq!(ocr.url.as_deref(), Some("https://mcp.example.com/sse"));
        assert_eq!(ocr.headers.get("X-Team").map(String::as_str), Some("core"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn blocked_mcp_env_keys_filtered_case_insensitively() {
        for bad in [
            "LD_PRELOAD",
            "ld_preload",
            "DYLD_INSERT_LIBRARIES",
            "Path",
            "NODE_OPTIONS",
            "bash_env",
            "PYTHONSTARTUP",
            "pythonpath",
            "NODE_EXTRA_CA_CERTS",
            "CURL_CA_BUNDLE",
            "REQUESTS_CA_BUNDLE",
            "SSL_CERT_DIR",
            "CARGO_BUILD_RUSTC_WRAPPER",
            "PATHEXT",
            "comspec",
        ] {
            assert!(is_blocked_mcp_env_key(bad), "expected {bad} to be blocked");
        }
        assert!(!is_blocked_mcp_env_key("API_MODE"));
        assert!(!is_blocked_mcp_env_key("KOVA_MCP_SECRET"));
    }

    #[test]
    fn parse_sse_json_rpc_handles_interleaved_list_changed_notification() {
        let sse = concat!(
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"ping\",\"description\":\"ok\"}]}}\n\n",
        );
        let parsed = parse_sse_or_json_rpc("demo-sse", "text/event-stream", sse, 2).unwrap();
        assert_eq!(parsed["id"], 2);
        assert_eq!(parsed["result"]["tools"][0]["name"], "ping");
    }

    #[test]
    fn warm_http_session_stores_and_evicts_session_id() {
        let sid = "test-http-session-id-wave2";
        let fp = http_session_fingerprint("https://mcp.example.com", None, &HashMap::new());
        store_warm_http_session(sid, fp.clone(), Some("sess-abc-123".into()));
        assert_eq!(
            get_warm_http_session_id(sid, &fp),
            Some((true, Some("sess-abc-123".into())))
        );
        assert_eq!(get_warm_http_session_id(sid, "other-fp"), None);
        store_warm_http_session(sid, fp.clone(), Some("sess-def-456".into()));
        close_warm_mcp_session(sid);
        assert_eq!(get_warm_http_session_id(sid, &fp), None);
    }

    #[test]
    fn list_changed_invalidates_discovery_cache_and_emits_event() {
        let sid = "test-list-changed-cache";
        let tools = parse_tools_json(&json!({
            "result": { "tools": [{ "name": "old_tool", "description": "old" }] }
        }));
        cache_discovered_tools(sid, tools);
        assert!(cached_discovered_tools(sid).is_some());

        handle_mcp_notification(sid, "notifications/resources/list_changed");
        assert!(cached_discovered_tools(sid).is_none());
        let events = crate::events::event_stream_recent(Some(20));
        assert!(events.iter().any(|e| {
            e.kind == "mcp.list_changed"
                && e.payload.get("serverId").and_then(Value::as_str) == Some(sid)
                && e.payload.get("kind").and_then(Value::as_str) == Some("resources")
        }));
    }

    fn read_test_http_request(
        stream: &mut std::net::TcpStream,
    ) -> (String, HashMap<String, String>, String) {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let mut tmp = [0u8; 2048];
        let mut header_end = None;
        while header_end.is_none() {
            let n = stream.read(&mut tmp).unwrap();
            assert!(n > 0, "unexpected eof before headers");
            buf.extend_from_slice(&tmp[..n]);
            header_end = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4);
        }
        let h_end = header_end.unwrap();
        let head = String::from_utf8_lossy(&buf[..h_end]).to_string();
        let mut lines = head.split("\r\n");
        let first = lines.next().unwrap_or("").to_string();
        let method = first.split_whitespace().next().unwrap_or("").to_string();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let len: usize = headers
            .get("content-length")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let mut body = buf[h_end..].to_vec();
        while body.len() < len {
            let n = stream.read(&mut tmp).unwrap();
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(len);
        (
            method,
            headers,
            String::from_utf8_lossy(&body).to_string(),
        )
    }

    fn write_test_http_response(
        stream: &mut std::net::TcpStream,
        status: &str,
        session_id: Option<&str>,
        body: &str,
    ) {
        let mut extra = String::new();
        if let Some(sid) = session_id {
            extra.push_str(&format!("Mcp-Session-Id: {sid}\r\n"));
        }
        let resp = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    }

    #[test]
    fn http_404_session_reinitializes_once_and_retries_discovery() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server_thread = thread::spawn(move || {
            let mut init_count = 0usize;
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let (_method, headers, body) = read_test_http_request(&mut stream);
                let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let rpc_method = payload.get("method").and_then(Value::as_str).unwrap_or("");
                let sid_header = headers.get("mcp-session-id").map(String::as_str);
                match rpc_method {
                    "initialize" => {
                        init_count += 1;
                        let sid = if init_count == 1 { "sess-old" } else { "sess-new" };
                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": payload.get("id").cloned().unwrap_or(json!(1)),
                            "result": { "protocolVersion": MCP_PROTOCOL_VERSION, "capabilities": {} }
                        })
                        .to_string();
                        write_test_http_response(&mut stream, "200 OK", Some(sid), &resp);
                    }
                    "notifications/initialized" => {
                        write_test_http_response(&mut stream, "202 Accepted", None, "");
                    }
                    "tools/list" => {
                        if sid_header == Some("sess-old") {
                            write_test_http_response(
                                &mut stream,
                                "404 Not Found",
                                None,
                                r#"{"error":"session expired"}"#,
                            );
                        } else {
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": payload.get("id").cloned().unwrap_or(json!(2)),
                                "result": { "tools": [{ "name": "fresh_tool", "description": "after reconnect" }] }
                            })
                            .to_string();
                            write_test_http_response(&mut stream, "200 OK", None, &resp);
                        }
                    }
                    other => panic!("unexpected RPC method: {other}"),
                }
            }
        });

        let url = format!("http://{addr}/mcp");
        let server = McpServer {
            id: "mock_http_404".into(),
            name: "Mock HTTP 404".into(),
            transport: McpTransport::Https,
            command: None,
            args: vec![],
            url: Some(url.clone()),
            secret_name: None,
            enabled: true,
            env: HashMap::new(),
            headers: HashMap::new(),
        };
        let val = http_mcp_rpc_call(
            &server,
            "mock_http_404",
            "tools/list",
            &json!({}),
            None,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(val["result"]["tools"][0]["name"], "fresh_tool");
        server_thread.join().unwrap();
        let fp = http_session_fingerprint(&url, None, &HashMap::new());
        assert_eq!(
            get_warm_http_session_id("mock_http_404", &fp),
            Some((true, Some("sess-new".into())))
        );
        close_warm_mcp_session("mock_http_404");
        assert_eq!(get_warm_http_session_id("mock_http_404", &fp), None);
    }

    #[test]
    fn stdio_broken_pipe_reconnects_once_and_evicts_child_cleanly() {
        let base = std::env::temp_dir().join(format!(
            "kova-mcp-teardown-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let script = base.join("teardown-mcp.mjs");
        let count_file = base.join("spawns.txt");
        let pid_file = base.join("pid.txt");
        let js = r#"
import fs from "node:fs";
import readline from "node:readline";
const [countFile, pidFile] = process.argv.slice(2);
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) || 0 : 0;
const attempt = prev + 1;
fs.writeFileSync(countFile, String(attempt));
fs.writeFileSync(pidFile, String(process.pid));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\n");
  } else if (typeof msg.id === "number") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "attempt-" + attempt }] } }) + "\n");
    if (attempt === 1) {
      // Drop the warm stdio pipe after the first successful call.
      setTimeout(() => process.exit(0), 20);
    }
  }
});
"#;
        fs::write(&script, js).unwrap();
        let server = McpServer {
            id: "mock_reconnect".into(),
            name: "Mock Reconnect".into(),
            transport: McpTransport::Stdio,
            command: Some("node".into()),
            args: vec![
                script.to_string_lossy().to_string(),
                count_file.to_string_lossy().to_string(),
                pid_file.to_string_lossy().to_string(),
            ],
            url: None,
            secret_name: None,
            enabled: true,
            env: HashMap::new(),
            headers: HashMap::new(),
        };
        let first = call_mcp_with_retry(&server, "mock_reconnect", "ping", &json!({}), None).unwrap();
        assert_eq!(first, "attempt-1");
        thread::sleep(Duration::from_millis(80));
        let second = call_mcp_with_retry(&server, "mock_reconnect", "ping", &json!({}), None).unwrap();
        assert_eq!(second, "attempt-2");
        assert_eq!(fs::read_to_string(&count_file).unwrap().trim(), "2");
        #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
        let second_pid: i32 = fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        close_warm_mcp_session("mock_reconnect");
        #[cfg(target_os = "linux")]
        {
            let mut gone = false;
            for _ in 0..40 {
                if !Path::new(&format!("/proc/{second_pid}")).exists() {
                    gone = true;
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
            assert!(gone, "evicted stdio child process {second_pid} was not killed");
        }
        let _ = fs::remove_dir_all(&base);
    }

}
