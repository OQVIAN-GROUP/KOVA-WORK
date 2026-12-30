//! Provider & Auth Registry — supports existing CLI subscriptions (`claude`,
//! `codex`, `gemini`, `opencode`), Vault-backed API keys (Anthropic, OpenAI,
//! Gemini, OpenRouter, Chutes, custom OpenAI-compatible), OAuth/CLI login
//! hints, and zero-key local endpoints (Ollama, LM Studio).
//!
//! Security invariants:
//! - Raw API keys are stored only in `secrets.rs` (OS keychain / 0600 file vault),
//!   never written into `providers.json`, and never returned to the renderer.
//! - Subscription auth checks test file/env *existence* only — token files are never read.
//! - Plain `http://` base URLs are restricted strictly to loopback hosts.
//! - CLI binary names disallow paths and shell metacharacters.

use crate::secrets::{present_secret_names, read_secret_internal, write_secret_internal, SecretVaultLock};
use crate::util::{hive_root, read_json_capped, write_json_atomic, no_window};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::State;

const MAX_PROVIDERS_JSON_BYTES: u64 = 256 * 1024;
const MAX_CUSTOM_PROVIDERS: usize = 256;
const KILO_GATEWAY_URL: &str = "https://ai-gateway.kilo.ai/api/v1";

pub(crate) fn is_opencode_inference(base: &str) -> bool {
    matches!(base.trim_end_matches('/'),
        "https://opencode.ai/inference/openai/v1" | "https://opencode.ai/inference/go/openai/v1")
}

pub(crate) fn is_opencode_cli_free_model(id: &str) -> bool {
    id.strip_prefix("opencode/").is_some_and(|m| m == "big-pickle" || m.ends_with("-free"))
        && crate::agent_exec::validate_cli_model(id).is_ok()
}

fn is_opencode_catalog_model(id: &str) -> bool {
    (id.starts_with("opencode/") || id.starts_with("opencode-go/"))
        && crate::agent_exec::validate_cli_model(id).is_ok()
}

fn opencode_cli_models() -> Vec<RemoteModelItem> {
    let Ok(mut child) = no_window(Command::new("opencode"))
        .arg("models").stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return vec![] };
    let stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut output = String::new();
        let _ = stdout.take(1024 * 1024).read_to_string(&mut output);
        output
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return vec![],
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => { let _ = child.kill(); let _ = child.wait(); return vec![]; }
        }
    }
    reader.join().unwrap_or_default().lines()
        .filter(|id| is_opencode_catalog_model(id))
        .take(MAX_MODELS_PER_PROVIDER + 1).map(|id| RemoteModelItem {
            provider_id: "opencode-sub".into(), provider_label: "OpenCode CLI".into(),
            id: id.into(), name: id.trim_start_matches("opencode/").into(),
            free: is_opencode_cli_free_model(id),
        }).collect()
}

pub(crate) fn validate_opencode_model(base: &str, model: &str) -> Result<(), String> {
    if is_opencode_inference(base) && (model == "big-pickle" || model.ends_with("-free") || model.ends_with(":free") || model.ends_with("/free")) {
        return Err("OpenCode free-tier models require OpenCode CLI. Select a model under OpenCode CLI (free chat), or use Zen/Go for paid API runs.".into());
    }
    Ok(())
}

pub(crate) fn opencode_session_header(base: &str, session: &str) -> Option<(String, String)> {
    is_opencode_inference(base).then(|| (
        "x-opencode-session".into(),
        format!("ses_{}", <sha2::Sha256 as sha2::Digest>::digest(session.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()),
    ))
}

pub(crate) fn is_kilo_auto_free(base_url: &str, model: &str) -> bool {
    if base_url.trim_end_matches('/') != KILO_GATEWAY_URL {
        return false;
    }
    let lower = model.trim().to_ascii_lowercase();
    lower == "kilo-auto/free"
        || lower.ends_with(":free")
        || lower.ends_with("-free")
        || lower.ends_with("/free")
}

#[derive(Default)]
pub struct ProvidersLock(pub Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthMethod {
    Subscription,
    ApiKey,
    Oauth,
    Local,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub cli_bin: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    #[serde(default)]
    pub model_hint: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub custom: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct ProvidersStore {
    #[serde(default)]
    overrides: HashMap<String, bool>,
    #[serde(default)]
    custom_providers: Vec<ProviderConfig>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    pub base_url: Option<String>,
    pub cli_bin: Option<String>,
    pub secret_name: Option<String>,
    pub env_var: Option<String>,
    pub login_command: Option<String>,
    pub model_hint: Option<String>,
    pub enabled: bool,
    pub custom: bool,
    pub cli_installed: bool,
    pub vault_key_present: bool,
    pub env_var_present: bool,
    pub auth_file_present: bool,
    pub ready: bool,
    pub status_summary: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeResult {
    pub id: String,
    pub ok: bool,
    pub kind: &'static str,
    pub summary: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderInput {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub cli_bin: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    #[serde(default)]
    pub model_hint: Option<String>,
}

fn providers_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("providers.json"))
}

pub fn default_providers() -> Vec<ProviderConfig> {
    vec![
        ProviderConfig {
            id: "claude-sub".into(),
            label: "Claude (Subscription)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("claude".into()),
            secret_name: None,
            env_var: Some("ANTHROPIC_API_KEY".into()),
            login_command: Some("claude auth login".into()),
            model_hint: Some("claude-sonnet-4".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "codex-sub".into(),
            label: "Codex / ChatGPT (Subscription)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("codex".into()),
            secret_name: None,
            env_var: Some("OPENAI_API_KEY".into()),
            login_command: Some("codex login".into()),
            model_hint: Some("gpt-5".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "gemini-sub".into(),
            label: "Gemini CLI (Subscription)".into(),
            auth_method: AuthMethod::Oauth,
            base_url: None,
            cli_bin: Some("gemini".into()),
            secret_name: None,
            env_var: Some("GEMINI_API_KEY".into()),
            login_command: Some("gemini".into()),
            model_hint: Some("gemini-2.5-pro".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-sub".into(),
            label: "OpenCode (Subscription / Go)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("opencode".into()),
            secret_name: None,
            env_var: None,
            login_command: Some("opencode auth login".into()),
            model_hint: Some("opencode-go/kimi-k3".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "anthropic-api".into(),
            label: "Anthropic API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.anthropic.com/v1".into()),
            cli_bin: None,
            secret_name: Some("anthropic_api_key".into()),
            env_var: Some("ANTHROPIC_API_KEY".into()),
            login_command: None,
            model_hint: Some("claude-sonnet-4".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "openai-api".into(),
            label: "OpenAI API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.openai.com/v1".into()),
            cli_bin: None,
            secret_name: Some("openai_api_key".into()),
            env_var: Some("OPENAI_API_KEY".into()),
            login_command: None,
            model_hint: Some("gpt-4.1".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "gemini-api".into(),
            label: "Google Gemini API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://generativelanguage.googleapis.com/v1beta".into()),
            cli_bin: None,
            secret_name: Some("gemini_api_key".into()),
            env_var: Some("GEMINI_API_KEY".into()),
            login_command: None,
            model_hint: Some("gemini-3.5-flash-lite".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "openrouter-api".into(),
            label: "OpenRouter API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://openrouter.ai/api/v1".into()),
            cli_bin: None,
            secret_name: Some("openrouter_api_key".into()),
            env_var: Some("OPENROUTER_API_KEY".into()),
            login_command: None,
            model_hint: Some("anthropic/claude-sonnet-4".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "chutes-api".into(),
            label: "Chutes AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://llm.chutes.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("chutes_api_key".into()),
            env_var: Some("CHUTES_API_KEY".into()),
            login_command: None,
            model_hint: Some("deepseek-ai/DeepSeek-V3".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-zen".into(),
            label: "OpenCode Zen (API Key)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://opencode.ai/inference/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("opencode_api_key".into()),
            env_var: Some("OPENCODE_API_KEY".into()),
            login_command: None,
            model_hint: None,
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-go".into(),
            label: "OpenCode Go (API Key)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://opencode.ai/inference/go/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("opencode_api_key".into()),
            env_var: Some("OPENCODE_API_KEY".into()),
            login_command: None,
            model_hint: None,
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "groq-api".into(),
            label: "Groq".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.groq.com/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("groq_api_key".into()),
            env_var: Some("GROQ_API_KEY".into()),
            login_command: None,
            model_hint: Some("llama-3.3-70b-versatile".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "deepseek-api".into(),
            label: "DeepSeek".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.deepseek.com".into()),
            cli_bin: None,
            secret_name: Some("deepseek_api_key".into()),
            env_var: Some("DEEPSEEK_API_KEY".into()),
            login_command: None,
            model_hint: Some("deepseek-chat".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "mistral-api".into(),
            label: "Mistral AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.mistral.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("mistral_api_key".into()),
            env_var: Some("MISTRAL_API_KEY".into()),
            login_command: None,
            model_hint: Some("mistral-large-latest".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "xai-api".into(),
            label: "xAI (Grok)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.x.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("xai_api_key".into()),
            env_var: Some("XAI_API_KEY".into()),
            login_command: None,
            model_hint: Some("grok-3".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "together-api".into(),
            label: "Together AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.together.xyz/v1".into()),
            cli_bin: None,
            secret_name: Some("together_api_key".into()),
            env_var: Some("TOGETHER_API_KEY".into()),
            login_command: None,
            model_hint: Some("meta-llama/Llama-3.3-70B-Instruct-Turbo".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "fireworks-api".into(),
            label: "Fireworks AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.fireworks.ai/inference/v1".into()),
            cli_bin: None,
            secret_name: Some("fireworks_api_key".into()),
            env_var: Some("FIREWORKS_API_KEY".into()),
            login_command: None,
            model_hint: Some("accounts/fireworks/models/deepseek-v3".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "perplexity-api".into(),
            label: "Perplexity AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.perplexity.ai".into()),
            cli_bin: None,
            secret_name: Some("perplexity_api_key".into()),
            env_var: Some("PERPLEXITY_API_KEY".into()),
            login_command: None,
            model_hint: Some("sonar-pro".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "cerebras-api".into(),
            label: "Cerebras".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.cerebras.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("cerebras_api_key".into()),
            env_var: Some("CEREBRAS_API_KEY".into()),
            login_command: None,
            model_hint: Some("llama-3.3-70b".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "nvidia-api".into(),
            label: "NVIDIA NIM".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://integrate.api.nvidia.com/v1".into()),
            cli_bin: None,
            secret_name: Some("nvidia_api_key".into()),
            env_var: Some("NVIDIA_API_KEY".into()),
            login_command: None,
            model_hint: Some("meta/llama-3.3-70b-instruct".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "github-models".into(),
            label: "GitHub Models".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://models.github.ai/inference".into()),
            cli_bin: None,
            secret_name: Some("github_models_token".into()),
            env_var: Some("GITHUB_TOKEN".into()),
            login_command: None,
            model_hint: Some("openai/gpt-4.1".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "dashscope-api".into(),
            label: "Qwen / DashScope (Intl)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://dashscope-intl.aliyuncs.com/compatible-mode/v1".into()),
            cli_bin: None,
            secret_name: Some("dashscope_api_key".into()),
            env_var: Some("DASHSCOPE_API_KEY".into()),
            login_command: None,
            model_hint: Some("qwen-plus".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "moonshot-api".into(),
            label: "Moonshot / Kimi".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.moonshot.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("moonshot_api_key".into()),
            env_var: Some("MOONSHOT_API_KEY".into()),
            login_command: None,
            model_hint: Some("kimi-k2-0711-preview".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "tokenharbor-api".into(),
            label: "Token Harbor".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://tokenharbor.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("tokenharbor_api_key".into()),
            env_var: Some("TOKEN_HARBOR_API_KEY".into()),
            login_command: None,
            model_hint: Some("gpt-4.1".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "kilocode-api".into(),
            label: "Kilo Code Gateway".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some(KILO_GATEWAY_URL.into()),
            cli_bin: None,
            secret_name: Some("kilocode_api_key".into()),
            env_var: Some("KILO_API_KEY".into()),
            login_command: None,
            model_hint: Some("anthropic/claude-sonnet-4".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "ollama-local".into(),
            label: "Ollama (Local)".into(),
            auth_method: AuthMethod::Local,
            base_url: Some("http://127.0.0.1:11434/v1".into()),
            cli_bin: Some("ollama".into()),
            secret_name: None,
            env_var: None,
            login_command: Some("ollama serve".into()),
            model_hint: Some("llama3.1".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "lmstudio-local".into(),
            label: "LM Studio (Local)".into(),
            auth_method: AuthMethod::Local,
            base_url: Some("http://127.0.0.1:1234/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: Some("local-model".into()),
            protocol: None,
            enabled: true,
            custom: false,
        },
    ]
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

fn extract_host_port(url: &str) -> Result<(&str, String, u16), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err("Base URL must be 1-256 characters".into());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("Base URL must not contain whitespace or control characters".into());
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("Base URL must start with https:// (or http:// for localhost)".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("Base URL is missing a host".into());
    }
    if authority.contains('@') {
        return Err("Base URL must not embed credentials".into());
    }
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| "Invalid IPv6 host in base URL".to_string())?;
        let host = &authority[..=end + 1];
        let after = &bracketed[end + 1..];
        let port = if after.is_empty() {
            if scheme == "https" { 443 } else { 80 }
        } else if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| "Invalid port in base URL".to_string())?
        } else {
            return Err("Invalid authority in base URL".into());
        };
        (host.to_string(), port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p.parse::<u16>().map_err(|_| "Invalid port in base URL".to_string())?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), if scheme == "https" { 443 } else { 80 })
    };
    if host.is_empty() || host.contains("..") {
        return Err("Invalid host in base URL".into());
    }
    if scheme == "http" && !is_loopback_host(&host) {
        return Err("Plain http:// is only allowed for loopback hosts (127.0.0.1, localhost, ::1)".into());
    }
    Ok((scheme, host, port))
}

pub fn validate_base_url(url: &str) -> Result<String, String> {
    extract_host_port(url)?;
    Ok(url.trim().trim_end_matches('/').to_string())
}

pub fn validate_provider_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty() || id.len() > 48 {
        return Err("Provider ID must be 1-48 characters".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    {
        return Err("Provider ID may only contain a-z, 0-9, '-' and '_'".into());
    }
    Ok(id)
}

pub fn validate_cli_bin(raw: &str) -> Result<String, String> {
    let bin = raw.trim();
    if bin.is_empty() || bin.len() > 32 {
        return Err("CLI binary name must be 1-32 characters".into());
    }
    if !bin
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("CLI binary name cannot contain paths or shell characters".into());
    }
    Ok(bin.to_string())
}

pub fn validate_secret_ref(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Secret name must be 1-64 characters".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err("Secret name may only contain letters, digits, '_', '-', '.'".into());
    }
    let lower = name.to_ascii_lowercase();
    let lb = lower.as_bytes();
    for (idx, _) in lower.match_indices("sk") {
        let prev_ok = idx == 0 || !lb[idx - 1].is_ascii_alphanumeric();
        let next = &lower[idx + 2..];
        if prev_ok && (next.starts_with('-') || next.starts_with('_')) {
            return Err("Secret name must be a Vault key ID, not a raw API key".into());
        }
    }
    for bad in ["ghp_", "gho_", "aiza", "akia", "xox", "nvapi-", "bearer"] {
        if lower.contains(bad) {
            return Err("Secret name must be a Vault key ID, not a raw API key".into());
        }
    }
    Ok(name.to_string())
}

fn validate_env_var(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Environment variable name must be 1-64 characters".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("Environment variable name must use A-Z, 0-9, and '_'".into());
    }
    Ok(name.to_string())
}

const CLI_PROBE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

fn cli_probe_cache() -> &'static Mutex<std::collections::HashMap<String, (bool, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<Mutex<std::collections::HashMap<String, (bool, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

pub(crate) fn clear_cli_probe_cache() {
    if let Ok(mut g) = cli_probe_cache().lock() {
        g.clear();
    }
}

fn cli_on_path(bin: &str) -> bool {
    let Ok(valid) = validate_cli_bin(bin) else {
        return false;
    };
    let now = std::time::Instant::now();
    if let Ok(g) = cli_probe_cache().lock() {
        if let Some(&(cached, ts)) = g.get(&valid) {
            if now.duration_since(ts) < CLI_PROBE_TTL {
                return cached;
            }
        }
    }
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    let found = std::env::split_paths(&path_var).any(|dir| {
        dir.join(&valid).is_file()
            || cfg!(windows)
                && ["exe", "cmd", "bat"]
                    .iter()
                    .any(|ext| dir.join(format!("{valid}.{ext}")).is_file())
    });
    if let Ok(mut g) = cli_probe_cache().lock() {
        g.insert(valid, (found, now));
    }
    found
}

/// Safe existence-only check for known subscription CLI auth files (never reads content).
fn auth_file_exists(cli_bin: Option<&str>) -> bool {
    let Some(bin) = cli_bin else { return false };
    let Some(home) = dirs::home_dir() else { return false };
    let candidates: Vec<PathBuf> = match bin {
        "claude" => vec![
            home.join(".claude").join(".credentials.json"),
            home.join(".claude.json"),
        ],
        "codex" => vec![home.join(".codex").join("auth.json")],
        "gemini" => vec![
            home.join(".gemini").join("oauth_creds.json"),
            home.join(".gemini").join("settings.json"),
        ],
        "opencode" => vec![
            home.join(".local").join("share").join("opencode").join("auth.json"),
            home.join(".config").join("opencode").join("opencode.json"),
        ],
        _ => Vec::new(),
    };
    candidates.iter().any(|p| p.is_file())
}

fn load_store() -> ProvidersStore {
    let Ok(path) = providers_path() else {
        return ProvidersStore::default();
    };
    if !path.exists() {
        return ProvidersStore::default();
    }
    read_json_capped(&path, MAX_PROVIDERS_JSON_BYTES, serde_json::json!({}))
        .ok()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn save_store(store: &ProvidersStore) -> Result<(), String> {
    let path = providers_path()?;
    let value = serde_json::to_value(store).map_err(|e| format!("Serialize providers error: {e}"))?;
    write_json_atomic(&path, &value, MAX_PROVIDERS_JSON_BYTES)
}

fn merge_config_custom_providers(
    list: &mut Vec<ProviderConfig>,
    extras: Vec<crate::config::CustomProviderConfig>,
) {
    let mut seen: HashSet<String> = list.iter().map(|p| p.id.clone()).collect();
    for cp in extras {
        let Ok(id) = validate_provider_id(&cp.id) else {
            continue;
        };
        if seen.contains(&id) {
            continue;
        }
        let Ok(base_url) = validate_base_url(&cp.base_url) else {
            continue;
        };
        let label = if cp.label.trim().is_empty() {
            id.clone()
        } else {
            cp.label.trim().to_string()
        };
        let secret_name = cp
            .vault_key_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| validate_secret_ref(s).ok());
        seen.insert(id.clone());
        list.push(ProviderConfig {
            id,
            label,
            auth_method: AuthMethod::ApiKey,
            base_url: Some(base_url),
            cli_bin: None,
            secret_name,
            env_var: None,
            login_command: None,
            model_hint: cp.default_model.clone().or_else(|| cp.models.first().cloned()),
            protocol: cp.protocol.clone(),
            enabled: true,
            custom: true,
        });
    }
}

fn merged_configs(store: &ProvidersStore) -> Vec<ProviderConfig> {
    let mut list = default_providers();
    for custom in &store.custom_providers {
        if !list.iter().any(|p| p.id == custom.id) {
            list.push(custom.clone());
        }
    }
    if let Ok(settings) = crate::config::settings_get() {
        merge_config_custom_providers(&mut list, settings.custom_providers);
    }
    for item in &mut list {
        if let Some(flag) = store.overrides.get(&item.id) {
            item.enabled = *flag;
        }
    }
    list
}

fn lookup_provider_in_list(list: &[ProviderConfig], provider: &str) -> Option<ProviderConfig> {
    let key = provider.trim().to_ascii_lowercase();
    if let Some(exact) = list.iter().find(|p| p.enabled && p.id == key) {
        return Some(exact.clone());
    }
    let prefix = format!("{key}-");
    list.iter()
        .find(|p| p.enabled && p.id.starts_with(&prefix))
        .cloned()
}

/// Rust-only lookup for built-in and custom OpenAI-compatible provider configs.
pub(crate) fn lookup_provider_config(provider: &str) -> Option<ProviderConfig> {
    let store = load_store();
    let list = merged_configs(&store);
    lookup_provider_in_list(&list, provider)
}

/// Rust-only lookup for built-in and custom OpenAI-compatible provider base URLs.
pub(crate) fn lookup_provider_base_url(provider: &str) -> Option<String> {
    lookup_provider_config(provider).and_then(|p| p.base_url)
}

fn status_from_config(cfg: ProviderConfig, vault_names: &HashSet<String>) -> ProviderStatus {
    let cli_installed = cfg.cli_bin.as_deref().map(cli_on_path).unwrap_or(false);
    let vault_key_present = cfg
        .secret_name
        .as_deref()
        .map(|name| vault_names.contains(name))
        .unwrap_or(false);
    let env_var_present = cfg
        .env_var
        .as_deref()
        .map(|k| std::env::var_os(k).map(|v| !v.is_empty()).unwrap_or(false))
        .unwrap_or(false);
    let auth_file_present = auth_file_exists(cfg.cli_bin.as_deref());

    let (ready, status_summary) = match cfg.auth_method {
        AuthMethod::Subscription | AuthMethod::Oauth => {
            if cli_installed && (auth_file_present || env_var_present) {
                (true, "CLI ready & signed in".into())
            } else if cli_installed {
                (false, "CLI installed — run login command".into())
            } else if env_var_present {
                (true, "API env var detected".into())
            } else {
                (false, "CLI not found on PATH".into())
            }
        }
        AuthMethod::ApiKey => {
            if vault_key_present {
                (true, "API key saved in Vault".into())
            } else if env_var_present {
                (true, "API key detected in env".into())
            } else {
                (false, "Add API key to enable".into())
            }
        }
        AuthMethod::Local => {
            if cli_installed {
                (true, "Local runtime detected — click Test".into())
            } else {
                (false, "Local endpoint — click Test to probe".into())
            }
        }
    };

    ProviderStatus {
        id: cfg.id,
        label: cfg.label,
        auth_method: cfg.auth_method,
        base_url: cfg.base_url,
        cli_bin: cfg.cli_bin,
        secret_name: cfg.secret_name,
        env_var: cfg.env_var,
        login_command: cfg.login_command,
        model_hint: cfg.model_hint,
        enabled: cfg.enabled,
        custom: cfg.custom,
        cli_installed,
        vault_key_present,
        env_var_present,
        auth_file_present,
        ready,
        status_summary,
    }
}

fn find_provider(store: &ProvidersStore, id: &str) -> Result<ProviderConfig, String> {
    let target = id.trim().to_ascii_lowercase();
    merged_configs(store)
        .into_iter()
        .find(|p| p.id == target)
        .ok_or_else(|| format!("Unknown provider '{id}'"))
}

fn probe_loopback_url(url: &str) -> ProviderProbeResult {
    let (_scheme, host, port) = match extract_host_port(url) {
        Ok(parts) => parts,
        Err(err) => {
            return ProviderProbeResult {
                id: String::new(),
                ok: false,
                kind: "local-tcp",
                summary: err,
            };
        }
    };
    let clean_host = host.trim_matches(['[', ']']);
    let addr_str = format!("{clean_host}:{port}");
    let mut addrs = match addr_str.to_socket_addrs() {
        Ok(iter) => iter,
        Err(err) => {
            return ProviderProbeResult {
                id: String::new(),
                ok: false,
                kind: "local-tcp",
                summary: format!("Resolve failed: {err}"),
            };
        }
    };
    let Some(sock) = addrs.next() else {
        return ProviderProbeResult {
            id: String::new(),
            ok: false,
            kind: "local-tcp",
            summary: "No loopback address resolved".into(),
        };
    };
    match TcpStream::connect_timeout(&sock, Duration::from_millis(500)) {
        Ok(_) => ProviderProbeResult {
            id: String::new(),
            ok: true,
            kind: "local-tcp",
            summary: format!("Reachable at {host}:{port}"),
        },
        Err(_) => ProviderProbeResult {
            id: String::new(),
            ok: false,
            kind: "local-tcp",
            summary: format!("Not listening on {host}:{port}"),
        },
    }
}

fn normalize_custom_input(input: CustomProviderInput) -> Result<ProviderConfig, String> {
    let id = validate_provider_id(&input.id)?;
    let builtin_ids: HashSet<String> = default_providers().into_iter().map(|p| p.id).collect();
    if builtin_ids.contains(&id) {
        return Err(format!("Provider ID '{id}' is reserved for a built-in provider"));
    }
    let label = input.label.trim();
    if label.is_empty() || label.len() > 64 {
        return Err("Label must be 1-64 characters".into());
    }
    let base_url = match input.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) => Some(validate_base_url(url)?),
        None => None,
    };
    let cli_bin = match input.cli_bin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(bin) => Some(validate_cli_bin(bin)?),
        None => None,
    };
    let secret_name = match input.secret_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sec) => Some(validate_secret_ref(sec)?),
        None if input.auth_method == AuthMethod::ApiKey => Some(format!("provider_{id}_api_key")),
        None => None,
    };
    let env_var = match input.env_var.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ev) => Some(validate_env_var(ev)?),
        None => None,
    };
    let login_command = input
        .login_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 96 && !s.bytes().any(|b| matches!(b, b';' | b'&' | b'|' | b'`' | b'$' | b'>' | b'<')))
        .map(ToString::to_string);
    let model_hint = input
        .model_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 80)
        .map(ToString::to_string);

    match input.auth_method {
        AuthMethod::ApiKey | AuthMethod::Local if base_url.is_none() => {
            return Err("Base URL is required for API key and local providers".into());
        }
        AuthMethod::Subscription | AuthMethod::Oauth if cli_bin.is_none() => {
            return Err("CLI binary name is required for subscription and OAuth providers".into());
        }
        _ => {}
    }

    Ok(ProviderConfig {
        id,
        label: label.to_string(),
        auth_method: input.auth_method,
        base_url,
        cli_bin,
        secret_name,
        env_var,
        login_command,
        model_hint,
        protocol: None,
        enabled: true,
        custom: true,
    })
}

#[tauri::command]
pub fn providers_list(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
) -> Result<Vec<ProviderStatus>, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    let store = load_store();
    Ok(merged_configs(&store)
        .into_iter()
        .map(|cfg| status_from_config(cfg, &vault_names))
        .collect())
}

#[tauri::command]
pub fn providers_set_api_key(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
    api_key: String,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let store = load_store();
    let cfg = find_provider(&store, &id)?;
    let secret_name = cfg
        .secret_name
        .clone()
        .unwrap_or_else(|| format!("provider_{}_api_key", cfg.id));
    let key_trimmed = api_key.trim();
    if key_trimmed.is_empty() {
        return Err("API key cannot be empty".into());
    }
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        write_secret_internal(&secret_name, key_trimmed)?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_toggle(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
    enabled: bool,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let mut store = load_store();
    let mut cfg = find_provider(&store, &id)?;
    cfg.enabled = enabled;
    store.overrides.insert(cfg.id.clone(), enabled);
    save_store(&store)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_upsert_custom(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    input: CustomProviderInput,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let cfg = normalize_custom_input(input)?;
    let mut store = load_store();
    if let Some(pos) = store.custom_providers.iter().position(|p| p.id == cfg.id) {
        store.custom_providers[pos] = cfg.clone();
    } else {
        if store.custom_providers.len() >= MAX_CUSTOM_PROVIDERS {
            return Err(format!("Custom provider limit reached ({MAX_CUSTOM_PROVIDERS})"));
        }
        store.custom_providers.push(cfg.clone());
    }
    save_store(&store)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_remove_custom(
    lock: State<'_, ProvidersLock>,
    id: String,
) -> Result<bool, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let target = id.trim().to_ascii_lowercase();
    let mut store = load_store();
    let before = store.custom_providers.len();
    store.custom_providers.retain(|p| p.id != target);
    store.overrides.remove(&target);
    let removed = store.custom_providers.len() < before;
    if removed {
        save_store(&store)?;
    }
    Ok(removed)
}

#[tauri::command]
pub async fn providers_test(app: tauri::AppHandle, id: String) -> Result<ProviderProbeResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || providers_test_blocking(app.state::<ProvidersLock>(), app.state::<SecretVaultLock>(), id)).await
}

pub(crate) fn allowlisted_cli_login_spec(provider_id: &str) -> Option<(&'static str, &'static [&'static str])> {
    match provider_id {
        "codex-sub" => Some(("codex", &["login"])),
        "claude-sub" => Some(("claude", &["auth", "login"])),
        "gemini-sub" => Some(("gemini", &[])),
        "opencode-sub" => Some(("opencode", &["auth", "login"])),
        _ => None,
    }
}

#[tauri::command]
pub async fn providers_launch_cli_login(id: String) -> Result<Value, String> {
    let clean_id = id.trim().to_string();
    let (bin, args) = allowlisted_cli_login_spec(&clean_id)
        .ok_or_else(|| "This provider does not support 1-click CLI login".to_string())?;
    crate::util::run_blocking(move || {
        clear_cli_probe_cache();
        if !cli_on_path(bin) {
            return Err(format!(
                "'{bin}' CLI is not installed on PATH. Install it first, then click Sign in."
            ));
        }
        no_window(Command::new(bin))
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to launch '{bin}' login: {e}"))?;
        let command = format!("{bin} {}", args.join(" ")).trim().to_string();
        Ok(json!({
            "started": true,
            "providerId": clean_id,
            "command": command,
        }))
    })
    .await
}

fn providers_test_blocking(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
) -> Result<ProviderProbeResult, String> {
    clear_cli_probe_cache();
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let store = load_store();
    let cfg = find_provider(&store, &id)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    let status = status_from_config(cfg.clone(), &vault_names);
    let mut result = match cfg.auth_method {
        AuthMethod::Local => {
            if let Some(url) = cfg.base_url.as_deref() {
                if let Ok((_, host, _)) = extract_host_port(url) {
                    if is_loopback_host(&host) {
                        probe_loopback_url(url)
                    } else {
                        ProviderProbeResult {
                            id: cfg.id.clone(),
                            ok: false,
                            kind: "local-tcp",
                            summary: "TCP probe only runs on loopback addresses".into(),
                        }
                    }
                } else {
                    ProviderProbeResult {
                        id: cfg.id.clone(),
                        ok: false,
                        kind: "local-tcp",
                        summary: "Invalid base URL".into(),
                    }
                }
            } else {
                ProviderProbeResult {
                    id: cfg.id.clone(),
                    ok: false,
                    kind: "local-tcp",
                    summary: "No base URL configured".into(),
                }
            }
        }
        AuthMethod::Subscription | AuthMethod::Oauth => ProviderProbeResult {
            id: cfg.id.clone(),
            ok: status.ready,
            kind: "cli-auth",
            summary: status.status_summary,
        },
        AuthMethod::ApiKey => {
            let url_ok = cfg.base_url.as_deref().map(|u| validate_base_url(u).is_ok()).unwrap_or(false);
            let ok = status.ready && url_ok;
            let summary = if ok {
                "Vault/env key present and HTTPS endpoint valid".into()
            } else if !url_ok {
                "Invalid endpoint URL".into()
            } else {
                "Missing API key in Vault or environment".into()
            };
            ProviderProbeResult {
                id: cfg.id.clone(),
                ok,
                kind: "vault-key",
                summary,
            }
        }
    };
    result.id = cfg.id;
    Ok(result)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelItem {
    pub provider_id: String,
    pub provider_label: String,
    pub id: String,
    pub name: String,
    pub free: bool,
}

/// Per-provider catalog outcome (#312) so the selector can show partial
/// failures and truncation instead of silently dropping providers.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogStatus {
    pub provider_id: String,
    pub provider_label: String,
    pub ok: bool,
    pub model_count: usize,
    pub error: Option<String>,
    pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogResult {
    pub models: Vec<RemoteModelItem>,
    pub statuses: Vec<ProviderCatalogStatus>,
    pub incomplete: bool,
}

// ---------------------------------------------------------------------------
// Per-model pricing (#313)
// ---------------------------------------------------------------------------

/// Fallback rates (USD per 1M tokens) for models that cannot be matched to a
/// catalog price or a known static fallback. Matches the previous flat
/// $0.003/1K input and $0.015/1K output estimate.
pub(crate) const DEFAULT_INPUT_PER_1M: f64 = 3.0;
pub(crate) const DEFAULT_OUTPUT_PER_1M: f64 = 15.0;
const PRICING_CACHE_MAX_BYTES: u64 = 2 * 1024 * 1024;
const PRICING_CACHE_MAX_ENTRIES: usize = 20_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelPricing {
    pub input_per_1m: f64,
    pub output_per_1m: f64,
}

impl ModelPricing {
    pub(crate) const fn new(input_per_1m: f64, output_per_1m: f64) -> Self {
        Self { input_per_1m, output_per_1m }
    }

    pub(crate) const fn free() -> Self {
        Self::new(0.0, 0.0)
    }

    pub(crate) fn cost_usd(self, input_tokens: u64, output_tokens: u64) -> f64 {
        let cost = (input_tokens as f64 / 1_000_000.0) * self.input_per_1m
            + (output_tokens as f64 / 1_000_000.0) * self.output_per_1m;
        ((cost * 1_000_000.0).round()) / 1_000_000.0
    }
}

fn pricing_cache_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("model_pricing.json"))
}

fn canonical_pricing_provider(provider_id: &str) -> String {
    match provider_id.trim().to_ascii_lowercase().as_str() {
        "kilo" | "kilo-code" | "kilo_code" | "kilocode" => "kilocode-api".into(),
        "openrouter" => "openrouter-api".into(),
        other => other.to_string(),
    }
}

fn normalize_pricing_key(provider_id: &str, model: &str) -> String {
    format!(
        "{}::{}",
        canonical_pricing_provider(provider_id),
        model.trim().to_ascii_lowercase()
    )
}

fn parse_price_number(val: Option<&Value>) -> Option<f64> {
    let n = match val? {
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        Value::Number(n) => n.as_f64()?,
        _ => return None,
    };
    (n.is_finite() && n >= 0.0).then_some(n)
}

/// Catalog pricing units differ by provider: OpenRouter and Kilo expose
/// `pricing.prompt` / `pricing.completion` as USD per token, while Chutes
/// exposes the same keys already normalized to USD per 1M tokens. Negative
/// sentinel values (e.g. kilo `-1`) mean unknown. Other providers are not
/// parsed here because their pricing units are undocumented/absent.
fn parse_catalog_pricing(provider_id: &str, entry: &Value) -> Option<ModelPricing> {
    let provider = canonical_pricing_provider(provider_id);
    let pricing = entry.get("pricing")?;
    let input = parse_price_number(pricing.get("prompt"))?;
    let output = parse_price_number(pricing.get("completion"))?;
    match provider.as_str() {
        "openrouter-api" | "kilocode-api" => {
            Some(ModelPricing::new(input * 1_000_000.0, output * 1_000_000.0))
        }
        "chutes-api" => Some(ModelPricing::new(input, output)),
        _ => None,
    }
}

fn is_local_or_free_model(provider_id: &str, model: &str) -> bool {
    let provider = provider_id.trim().to_ascii_lowercase();
    if matches!(provider.as_str(), "ollama-local" | "lmstudio-local") {
        return true;
    }
    let lower = model.trim().to_ascii_lowercase();
    lower == "kilo-auto/free"
        || lower == "big-pickle"
        || lower.ends_with(":free")
        || lower.ends_with("/free")
        || lower.ends_with("-free")
        || lower.contains("/free/")
}

fn static_fallback_pricing(model: &str) -> Option<ModelPricing> {
    let lower = model.trim().to_ascii_lowercase();
    let m = lower
        .strip_prefix("models/")
        .unwrap_or(&lower)
        .rsplit('/')
        .next()
        .unwrap_or(&lower);
    // OpenAI
    if m.starts_with("gpt-4.1-nano") {
        return Some(ModelPricing::new(0.10, 0.40));
    }
    if m.starts_with("gpt-4.1-mini") {
        return Some(ModelPricing::new(0.40, 1.60));
    }
    if m.starts_with("gpt-4.1") {
        return Some(ModelPricing::new(2.00, 8.00));
    }
    if m.starts_with("gpt-4o-mini") {
        return Some(ModelPricing::new(0.15, 0.60));
    }
    if m.starts_with("gpt-4o") {
        return Some(ModelPricing::new(2.50, 10.00));
    }
    if m.starts_with("gpt-5-nano") {
        return Some(ModelPricing::new(0.05, 0.40));
    }
    if m.starts_with("gpt-5-mini") {
        return Some(ModelPricing::new(0.25, 2.00));
    }
    if m.starts_with("gpt-5") {
        return Some(ModelPricing::new(1.25, 10.00));
    }
    if m.starts_with("o4-mini") || m.starts_with("o3-mini") {
        return Some(ModelPricing::new(1.10, 4.40));
    }
    if m == "o3" || m.starts_with("o3-2") {
        return Some(ModelPricing::new(2.00, 8.00));
    }
    // Anthropic
    if m.contains("opus") {
        return Some(ModelPricing::new(15.00, 75.00));
    }
    if m.contains("sonnet") {
        return Some(ModelPricing::new(3.00, 15.00));
    }
    if m.contains("haiku") {
        return Some(ModelPricing::new(0.80, 4.00));
    }
    // Google Gemini
    if m.contains("gemini") {
        if m.contains("flash-lite") {
            return Some(ModelPricing::new(0.10, 0.40));
        }
        if m.contains("flash") {
            return Some(ModelPricing::new(0.30, 2.50));
        }
        if m.contains("pro") {
            return Some(ModelPricing::new(1.25, 10.00));
        }
    }
    None
}

/// Resolve pricing from (in order): free/local rules, catalog cache, static
/// OpenAI/Anthropic/Gemini fallback, then the conservative default.
fn resolve_model_pricing(
    provider_id: &str,
    model: &str,
    catalog: &BTreeMap<String, ModelPricing>,
) -> ModelPricing {
    if is_local_or_free_model(provider_id, model) {
        return ModelPricing::free();
    }
    let trimmed = model.trim();
    if let Some(p) = catalog.get(&normalize_pricing_key(provider_id, trimmed)) {
        return *p;
    }
    let stripped = trimmed.trim_start_matches("models/");
    if stripped != trimmed {
        if let Some(p) = catalog.get(&normalize_pricing_key(provider_id, stripped)) {
            return *p;
        }
    }
    if let Some(p) = static_fallback_pricing(trimmed) {
        return p;
    }
    ModelPricing::new(DEFAULT_INPUT_PER_1M, DEFAULT_OUTPUT_PER_1M)
}

fn read_pricing_cache() -> BTreeMap<String, ModelPricing> {
    let Ok(path) = pricing_cache_path() else {
        return BTreeMap::new();
    };
    let Ok(val) = read_json_capped(&path, PRICING_CACHE_MAX_BYTES, json!({})) else {
        return BTreeMap::new();
    };
    let Some(entries) = val.get("entries").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    entries
        .iter()
        .filter_map(|(key, raw)| {
            serde_json::from_value::<ModelPricing>(raw.clone())
                .ok()
                .filter(|p| p.input_per_1m.is_finite() && p.output_per_1m.is_finite())
                .map(|p| (key.clone(), p))
        })
        .collect()
}

/// Merge freshly fetched catalog pricing into the on-disk cache. Best effort:
/// pricing persistence must never break model discovery.
fn store_catalog_pricing(fresh: &BTreeMap<String, ModelPricing>) {
    if fresh.is_empty() {
        return;
    }
    let Ok(path) = pricing_cache_path() else {
        return;
    };
    let mut merged = read_pricing_cache();
    for (key, pricing) in fresh {
        merged.insert(key.clone(), *pricing);
    }
    if merged.len() > PRICING_CACHE_MAX_ENTRIES {
        let keep_from = merged.len() - PRICING_CACHE_MAX_ENTRIES;
        let keys: Vec<String> = merged.keys().skip(keep_from).cloned().collect();
        merged.retain(|k, _| keys.iter().any(|keep| keep == k));
    }
    let payload = json!({ "version": 1, "entries": merged });
    let _ = write_json_atomic(&path, &payload, PRICING_CACHE_MAX_BYTES);
}

pub(crate) fn model_pricing(provider_id: &str, model: &str) -> ModelPricing {
    resolve_model_pricing(provider_id, model, &read_pricing_cache())
}

pub(crate) fn estimate_model_cost_usd(
    provider_id: &str,
    model: &str,
    input_tokens: u64,
    output_tokens: u64,
) -> f64 {
    model_pricing(provider_id, model).cost_usd(input_tokens, output_tokens)
}

const MAX_MODELS_PER_PROVIDER: usize = 10_000;
const MAX_MODELS_TOTAL: usize = 50_000;
const MODELS_FETCH_TIMEOUT_SECS: u64 = 20;

fn is_public_model_catalog_provider(provider_id: &str) -> bool {
    matches!(
        provider_id.to_ascii_lowercase().as_str(),
        "openrouter-api" | "kilocode-api"
    )
}

fn models_http_client(is_loopback_http: bool) -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT_REMOTE: std::sync::OnceLock<reqwest::blocking::Client> =
        std::sync::OnceLock::new();
    static CLIENT_LOOPBACK: std::sync::OnceLock<reqwest::blocking::Client> =
        std::sync::OnceLock::new();
    let slot = if is_loopback_http {
        &CLIENT_LOOPBACK
    } else {
        &CLIENT_REMOTE
    };
    if let Some(c) = slot.get() {
        return Ok(c);
    }
    let mut builder = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(MODELS_FETCH_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(4);
    if is_loopback_http {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| format!("Failed initializing models HTTP client: {e}"))?;
    let _ = slot.set(client);
    Ok(slot.get().expect("client initialized"))
}

fn is_zero_price(val: Option<&Value>) -> bool {
    match val {
        Some(Value::String(s)) => s.trim().parse::<f64>().map(|n| n == 0.0).unwrap_or(false),
        Some(Value::Number(n)) => n.as_f64().map(|v| v == 0.0).unwrap_or(false),
        _ => false,
    }
}

fn models_url_for_provider(provider_id: &str, base: &str) -> String {
    let key_lower = provider_id.to_ascii_lowercase();
    if base.ends_with("/models") {
        base.to_string()
    } else if base == "https://opencode.ai/inference/openai/v1" {
        "https://opencode.ai/inference/v1/models".into()
    } else if base == "https://opencode.ai/inference/go/openai/v1" {
        "https://opencode.ai/inference/go/v1/models".into()
    } else if key_lower == "ollama-local" {
        let root = base.strip_suffix("/v1").unwrap_or(base);
        format!("{root}/api/tags")
    } else if matches!(key_lower.as_str(), "anthropic" | "anthropic-api") {
        format!("{base}/models?limit={}", MAX_MODELS_PER_PROVIDER.min(1000))
    } else if matches!(key_lower.as_str(), "gemini" | "gemini-api" | "google") {
        format!("{base}/models?pageSize={}", MAX_MODELS_PER_PROVIDER.min(1000))
    } else {
        format!("{base}/models")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub is_cli: bool,
    pub is_local: bool,
    pub supports_streaming: bool,
    pub supports_tools: bool,
    pub supports_reasoning_effort: bool,
}

pub(crate) fn summarize_provider_capabilities(p: &ProviderConfig) -> ProviderCapabilities {
    let is_cli = matches!(p.auth_method, AuthMethod::Subscription | AuthMethod::Oauth);
    let is_local = p.auth_method == AuthMethod::Local;
    let id = p.id.to_ascii_lowercase();
    let supports_reasoning_effort = id.contains("openai")
        || id.contains("anthropic")
        || id.contains("gemini")
        || id.contains("codex")
        || id.contains("claude");
    ProviderCapabilities {
        is_cli,
        is_local,
        supports_streaming: true,
        supports_tools: true,
        supports_reasoning_effort,
    }
}

#[tauri::command]
pub fn providers_capabilities() -> Result<Vec<(String, ProviderCapabilities)>, String> {
    let store = load_store();
    Ok(merged_configs(&store)
        .iter()
        .map(|p| (p.id.clone(), summarize_provider_capabilities(p)))
        .collect())
}

fn entry_supports_generation(entry: &Value) -> bool {
    let Some(methods) = entry
        .get("supportedGenerationMethods")
        .and_then(Value::as_array)
    else {
        return true;
    };
    if methods.is_empty() {
        return true;
    }
    methods
        .iter()
        .any(|m| m.as_str().map(|s| s == "generateContent").unwrap_or(false))
}

#[cfg(test)]
fn parse_models_response(
    provider_id: &str,
    provider_label: &str,
    raw_json: &str,
) -> Result<Vec<RemoteModelItem>, String> {
    parse_models_response_with_pricing(provider_id, provider_label, raw_json)
        .map(|(items, _, _)| items)
}

type ParsedModelCatalog = (Vec<RemoteModelItem>, BTreeMap<String, ModelPricing>, bool);

/// Parse a provider `/models` response into items plus any catalog pricing.
/// Returns `(models, pricing, truncated)` where `truncated` is true when the
/// provider's cap dropped entries.
fn parse_models_response_with_pricing(
    provider_id: &str,
    provider_label: &str,
    raw_json: &str,
) -> Result<ParsedModelCatalog, String> {
    let val: Value =
        serde_json::from_str(raw_json).map_err(|e| format!("Invalid models JSON: {e}"))?;
    let mut items = Vec::new();
    let mut pricing_map = BTreeMap::new();
    let mut seen = HashSet::new();

    let (entries, is_models_shape) = if let Some(arr) = val.get("data").and_then(Value::as_array) {
        (Some(arr), false)
    } else if let Some(arr) = val.pointer("/data/models").and_then(Value::as_array) {
        (Some(arr), true)
    } else if let Some(arr) = val.get("models").and_then(Value::as_array) {
        (Some(arr), true)
    } else if let Some(arr) = val.get("items").and_then(Value::as_array) {
        (Some(arr), false)
    } else if let Some(arr) = val.as_array() {
        (Some(arr), false)
    } else {
        (None, false)
    };

    if let Some(arr) = entries {
        for entry in arr {
            if !entry_supports_generation(entry) {
                continue;
            }
            let raw_id = if is_models_shape {
                entry.get("name").or_else(|| entry.get("id"))
            } else {
                entry.get("id").or_else(|| entry.get("name"))
            }
            .and_then(Value::as_str)
            .map(str::trim);
            let Some(raw_id) = raw_id else {
                continue;
            };
            let id = raw_id.strip_prefix("models/").unwrap_or(raw_id);
            if matches!(provider_id, "opencode-zen" | "opencode-go") {
                let chat = entry.get("type").and_then(Value::as_str).is_none_or(|t| t == "chat");
                let cost = entry.pointer("/cost/text");
                let free_tier = provider_id == "opencode-zen" && (id == "big-pickle"
                    || id.ends_with("-free")
                    || cost.is_some_and(|c| is_zero_price(c.pointer("/input/price")) && is_zero_price(c.pointer("/output/price"))));
                if !chat || free_tier { continue; }
            }
            if id.is_empty() || !seen.insert(id.to_string()) {
                continue;
            }
            let name = entry
                .get("display_name")
                .or_else(|| entry.get("displayName"))
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .map(|s| s.strip_prefix("models/").unwrap_or(s))
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let pricing = entry.get("pricing");
            let price_free = pricing
                .map(|p| {
                    (is_zero_price(p.get("prompt")) && is_zero_price(p.get("completion")))
                        || (is_zero_price(p.get("input")) && is_zero_price(p.get("output")))
                })
                .unwrap_or(false);
            let flag_free = entry.get("free").and_then(Value::as_bool) == Some(true)
                || entry.get("is_free").and_then(Value::as_bool) == Some(true);
            let free = matches!(provider_id, "ollama-local" | "lmstudio-local")
                || price_free
                || flag_free
                || id.ends_with(":free")
                || id.contains("/free")
                || id.ends_with("-free")
                || name.to_ascii_lowercase().contains("free");
            let key = normalize_pricing_key(provider_id, id);
            if free {
                pricing_map.insert(key, ModelPricing::free());
            } else if let Some(pricing) = parse_catalog_pricing(provider_id, entry) {
                pricing_map.insert(key, pricing);
            }
            items.push(RemoteModelItem {
                provider_id: provider_id.to_string(),
                provider_label: provider_label.to_string(),
                id: id.to_string(),
                name,
                free,
            });
        }
    }

    items.sort_by(|a, b| {
        b.free
            .cmp(&a.free)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    let truncated = items.len() > MAX_MODELS_PER_PROVIDER;
    if truncated {
        items.truncate(MAX_MODELS_PER_PROVIDER);
    }
    Ok((items, pricing_map, truncated))
}

fn resolve_provider_secret(cfg: &ProviderConfig) -> Option<String> {
    cfg.secret_name
        .as_deref()
        .and_then(read_secret_internal)
        .or_else(|| {
            cfg.env_var
                .as_deref()
                .and_then(|ev| std::env::var(ev).ok())
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
}

/// Build provider-specific auth headers for the `/models` request. Kept pure
/// so unit tests can verify header names without making network calls.
fn models_auth_headers(
    provider_id: &str,
    secret: Option<&str>,
) -> Result<Vec<(&'static str, String)>, String> {
    let key_lower = provider_id.to_ascii_lowercase();
    if matches!(key_lower.as_str(), "anthropic" | "anthropic-api") {
        let key = secret
            .filter(|s| !s.is_empty())
            .ok_or("Missing Anthropic key")?;
        return Ok(vec![
            ("x-api-key", key.to_string()),
            ("anthropic-version", "2023-06-01".to_string()),
        ]);
    }
    if matches!(key_lower.as_str(), "gemini" | "gemini-api" | "google") {
        let key = secret
            .filter(|s| !s.is_empty())
            .ok_or("Missing Gemini key")?;
        return Ok(vec![("x-goog-api-key", key.to_string())]);
    }
    Ok(secret
        .filter(|s| !s.is_empty())
        .map(|key| vec![("Authorization", format!("Bearer {key}"))])
        .unwrap_or_default())
}

fn models_http_error_message(provider_label: &str, status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 => format!(
            "{provider_label} rejected the API key ({status}). Check the key in Settings \u{2192} Providers."
        ),
        404 => format!(
            "{provider_label} does not expose a /models endpoint ({status}). Enter a model ID manually."
        ),
        429 => format!(
            "{provider_label} rate-limited the model catalog ({status}). Retry in a moment."
        ),
        _ => format!("{provider_label} model list failed ({status})"),
    }
}

fn fetch_models_for_provider(
    cfg: &ProviderConfig,
    secret: Option<&str>,
) -> Result<ParsedModelCatalog, String> {
    let base = validate_base_url(cfg.base_url.as_deref().unwrap_or(""))?;
    let is_loopback_http = base.starts_with("http://");
    let url = models_url_for_provider(&cfg.id, &base);
    let client = models_http_client(is_loopback_http)?;
    let mut req = client.get(&url).header("Accept", "application/json");

    let auth_headers = models_auth_headers(&cfg.id, secret)?;
    let has_auth = !auth_headers.is_empty();
    for (name, value) in auth_headers {
        req = req.header(name, value);
    }
    if !has_auth
        && !is_loopback_http
        && !is_public_model_catalog_provider(&cfg.id)
    {
        return Err("Missing API key".into());
    }

    let resp = req.send().map_err(|e| {
        let msg = format!("Model fetch failed: {e}");
        secret.map(|s| msg.replace(s, "[REDACTED]")).unwrap_or(msg)
    })?;
    let mut status = resp.status();
    let final_resp = if status == reqwest::StatusCode::NOT_FOUND
        && !base.ends_with("/v1")
        && !url.ends_with("/v1/models")
        && !matches!(cfg.id.as_str(), "ollama-local" | "opencode-zen" | "opencode-go")
    {
        let fallback_url = format!("{base}/v1/models");
        let mut retry_req = client.get(&fallback_url).header("Accept", "application/json");
        for (name, value) in models_auth_headers(&cfg.id, secret)? {
            retry_req = retry_req.header(name, value);
        }
        let r2 = retry_req.send().map_err(|e| {
            let msg = format!("Model fetch failed: {e}");
            secret.map(|s| msg.replace(s, "[REDACTED]")).unwrap_or(msg)
        })?;
        status = r2.status();
        r2
    } else {
        resp
    };
    if !status.is_success() {
        return Err(models_http_error_message(&cfg.label, status));
    }
    let body = final_resp
        .text()
        .map_err(|e| format!("Failed reading models body: {e}"))?;
    parse_models_response_with_pricing(&cfg.id, &cfg.label, &body)
}

fn run_subscription_cli_models(cfg: &ProviderConfig) -> Result<Vec<RemoteModelItem>, String> {
    let bin = cfg.cli_bin.as_deref().ok_or_else(|| "CLI binary is unavailable".to_string())?;
    if !cli_on_path(bin) {
        return Err("CLI not found on PATH".into());
    }
    if !auth_file_exists(Some(bin)) && !cfg.env_var.as_deref().is_some_and(|key| {
        std::env::var_os(key).is_some_and(|value| !value.is_empty())
    }) {
        return Err("Signed-in session or provider environment authentication is unavailable".into());
    }
    let args: &[&str] = match cfg.id.as_str() {
        "gemini-sub" => &["--list-models", "--output-format", "json"],
        "codex-sub" => &["debug", "models"],
        _ => return Err("This provider does not expose a supported non-interactive model catalog".into()),
    };
    let mut child = no_window(Command::new(bin))
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start {bin}: {e}"))?;
    let stdout = child.stdout.take().ok_or_else(|| "CLI model output unavailable".to_string())?;
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut output = String::new();
        let _ = stdout.take(1024 * 1024).read_to_string(&mut output);
        output
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(MODELS_FETCH_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(status)) => return Err(format!("CLI model discovery failed ({status})")),
            Err(e) => return Err(format!("Failed to wait for CLI model discovery: {e}")),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("CLI model discovery timed out".into());
            }
        }
    }
    parse_subscription_cli_models(&cfg.id, &cfg.label, &reader.join().unwrap_or_default())
}

fn parse_subscription_cli_models(
    provider_id: &str,
    provider_label: &str,
    raw: &str,
) -> Result<Vec<RemoteModelItem>, String> {
    let val: Value = serde_json::from_str(raw.trim())
        .map_err(|_| "CLI returned no supported JSON model catalog".to_string())?;
    let entries = if let Some(arr) = val.as_array() {
        arr.as_slice()
    } else if let Some(arr) = val.get("models").and_then(Value::as_array) {
        arr.as_slice()
    } else if let Some(arr) = val.get("data").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        return Err("CLI returned no supported model catalog entries".into());
    };
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        if provider_id == "codex-sub" && entry.get("visibility").and_then(Value::as_str) == Some("hide") {
            continue;
        }
        let raw_id = entry.get("modelId")
            .or_else(|| entry.get("model_id"))
            .or_else(|| entry.get("slug"))
            .or_else(|| entry.get("id"))
            .or_else(|| entry.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let Some(id) = raw_id else { continue };
        if crate::agent_exec::validate_cli_model(id).is_err() {
            continue;
        }
        if !seen.insert(id.to_string()) {
            continue;
        }
        let name = entry.get("displayName")
            .or_else(|| entry.get("display_name"))
            .or_else(|| entry.get("title"))
            .or_else(|| entry.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(id)
            .to_string();
        items.push(RemoteModelItem {
            provider_id: provider_id.to_string(),
            provider_label: provider_label.to_string(),
            id: id.to_string(),
            name,
            free: false,
        });
    }
    items.sort_by_key(|item| item.name.to_ascii_lowercase());
    items.truncate(MAX_MODELS_PER_PROVIDER + 1);
    if items.is_empty() {
        return Err("CLI returned an empty model catalog".into());
    }
    Ok(items)
}

#[tauri::command]
pub async fn providers_fetch_models(
    app: tauri::AppHandle,
    provider_id: Option<String>,
) -> Result<Vec<RemoteModelItem>, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || {
        providers_fetch_catalog_blocking(app.state::<ProvidersLock>(), provider_id)
            .map(|r| r.models)
    })
    .await
}

#[tauri::command]
pub async fn providers_fetch_catalog(
    app: tauri::AppHandle,
    provider_id: Option<String>,
) -> Result<ModelCatalogResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || {
        providers_fetch_catalog_blocking(app.state::<ProvidersLock>(), provider_id)
    })
    .await
}

fn is_optional_global_catalog_skip(is_local: bool, err: &str) -> bool {
    is_local
        || err.contains("CLI not found on PATH")
        || err.contains("does not expose a supported non-interactive model catalog")
        || err.contains("Signed-in session or provider environment authentication is unavailable")
}

fn model_hint_fallback_item(cfg: &ProviderConfig) -> Option<RemoteModelItem> {
    let hint = cfg.model_hint.as_deref()?.trim();
    if hint.is_empty() {
        return None;
    }
    let free = hint.ends_with(":free") || hint.contains("/free") || hint.ends_with("-free");
    Some(RemoteModelItem {
        provider_id: cfg.id.clone(),
        provider_label: cfg.label.clone(),
        id: hint.to_string(),
        name: hint.to_string(),
        free,
    })
}

fn providers_fetch_catalog_blocking(
    lock: State<'_, ProvidersLock>,
    provider_id: Option<String>,
) -> Result<ModelCatalogResult, String> {
    let mut targets: Vec<(ProviderConfig, Option<String>)> = {
        let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
        let store = load_store();
        let configs: Vec<ProviderConfig> = if let Some(ref pid) = provider_id {
            vec![find_provider(&store, pid)?].into_iter()
                .filter(|p| matches!(p.auth_method, AuthMethod::ApiKey | AuthMethod::Local))
                .collect()
        } else {
            merged_configs(&store)
                .into_iter()
                .filter(|p| {
                    p.enabled
                        && p.base_url.is_some()
                        && matches!(p.auth_method, AuthMethod::ApiKey | AuthMethod::Local)
                })
                .collect()
        };
        configs
            .into_iter()
            .filter_map(|cfg| {
                let sec = resolve_provider_secret(&cfg);
                let explicit = provider_id.is_some() && cfg.id != "opencode-sub";
                if explicit
                    || cfg.auth_method == AuthMethod::Local
                    || sec.is_some()
                    || is_public_model_catalog_provider(&cfg.id)
                {
                    Some((cfg, sec))
                } else {
                    None
                }
            })
            .collect()
    };
    // Prioritize custom and keyed providers ahead of public catalogs so MAX_MODELS_TOTAL never drops them.
    targets.sort_by_key(|(cfg, sec)| {
        let priority = if cfg.custom || sec.is_some() { 0u8 } else { 1u8 };
        (priority, cfg.id.clone())
    });

    let mut statuses: Vec<ProviderCatalogStatus> = Vec::new();
    let mut all_models: Vec<RemoteModelItem> = Vec::new();
    let mut fresh_pricing: BTreeMap<String, ModelPricing> = BTreeMap::new();

    if provider_id.as_deref().is_none_or(|id| id == "opencode-sub") {
        let mut cli_models = opencode_cli_models();
        let truncated = cli_models.len() > MAX_MODELS_PER_PROVIDER;
        cli_models.truncate(MAX_MODELS_PER_PROVIDER);
        statuses.push(ProviderCatalogStatus {
            provider_id: "opencode-sub".into(),
            provider_label: "OpenCode CLI".into(),
            ok: !cli_models.is_empty(),
            model_count: cli_models.len(),
            error: cli_models.is_empty().then(|| "OpenCode CLI catalog unavailable".into()),
            truncated,
        });
        all_models.extend(cli_models);
    }

    let subscriptions: Vec<ProviderConfig> = {
        let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
        let store = load_store();
        merged_configs(&store).into_iter().filter(|cfg| {
            cfg.enabled && cfg.id != "opencode-sub"
                && matches!(cfg.auth_method, AuthMethod::Subscription | AuthMethod::Oauth)
                && provider_id.as_ref().is_none_or(|id| id == &cfg.id)
        }).collect()
    };
    for cfg in subscriptions {
        match run_subscription_cli_models(&cfg) {
            Ok(mut models) => {
                let truncated = models.len() > MAX_MODELS_PER_PROVIDER;
                models.truncate(MAX_MODELS_PER_PROVIDER);
                let count = models.len();
                all_models.append(&mut models);
                statuses.push(ProviderCatalogStatus {
                    provider_id: cfg.id, provider_label: cfg.label, ok: true,
                    model_count: count, error: None, truncated,
                });
            }
            Err(error) => {
                if provider_id.is_some() || !is_optional_global_catalog_skip(false, &error) {
                    statuses.push(ProviderCatalogStatus {
                        provider_id: cfg.id, provider_label: cfg.label, ok: false,
                        model_count: 0, error: Some(error), truncated: false,
                    });
                }
            }
        }
    }

    std::thread::scope(|s| {
        let handles: Vec<_> = targets
            .iter()
            .map(|(cfg, sec)| {
                let id = cfg.id.clone();
                let label = cfg.label.clone();
                let is_local = cfg.auth_method == AuthMethod::Local;
                let fallback = (sec.is_some() || cfg.custom)
                    .then(|| model_hint_fallback_item(cfg))
                    .flatten();
                let h = s.spawn(move || fetch_models_for_provider(cfg, sec.as_deref()));
                (id, label, is_local, fallback, h)
            })
            .collect();
        for (id, label, is_local, fallback, h) in handles {
            match h.join() {
                Ok(Ok((mut list, pricing, truncated))) => {
                    fresh_pricing.extend(pricing);
                    let live_models = !list.is_empty();
                    if list.is_empty() {
                        if let Some(fb) = fallback {
                            list.push(fb);
                        }
                    }
                    let count = list.len();
                    all_models.append(&mut list);
                    statuses.push(ProviderCatalogStatus {
                        provider_id: id,
                        provider_label: label,
                        ok: live_models,
                        model_count: count,
                        error: (!live_models).then(|| "Provider returned an empty model catalog".into()),
                        truncated,
                    });
                }
                Ok(Err(err)) => {
                    if let Some(fb) = fallback {
                        all_models.push(fb);
                    }
                    if provider_id.is_some() || !is_optional_global_catalog_skip(is_local, &err) {
                        statuses.push(ProviderCatalogStatus {
                            provider_id: id,
                            provider_label: label,
                            ok: false,
                            model_count: 0,
                            error: Some(err),
                            truncated: false,
                        });
                    }
                }
                Err(_) => {
                    statuses.push(ProviderCatalogStatus {
                        provider_id: id,
                        provider_label: label,
                        ok: false,
                        model_count: 0,
                        error: Some("Model fetch task failed".into()),
                        truncated: false,
                    });
                }
            }
        }
    });

    store_catalog_pricing(&fresh_pricing);

    let mut incomplete = statuses.iter().any(|s| !s.ok || s.truncated);
    if all_models.len() > MAX_MODELS_TOTAL {
        all_models.truncate(MAX_MODELS_TOTAL);
        incomplete = true;
    }

    Ok(ModelCatalogResult {
        models: all_models,
        statuses,
        incomplete,
    })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiscoveredModel {
    pub provider_id: String,
    pub id: String,
    pub label: String,
    pub base_url: String,
}

pub(crate) fn parse_ollama_tags_json(body: &str) -> Vec<LocalDiscoveredModel> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(models) = v.get("models").and_then(|m| m.as_array()) else {
        return Vec::new();
    };
    models
        .iter()
        .filter_map(|m| m.get("name").and_then(|n| n.as_str()))
        .map(|name| LocalDiscoveredModel {
            provider_id: "ollama-local".into(),
            id: name.to_string(),
            label: format!("{name} (Ollama)"),
            base_url: "http://127.0.0.1:11434".into(),
        })
        .collect()
}

pub(crate) fn parse_lmstudio_models_json(body: &str) -> Vec<LocalDiscoveredModel> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(data) = v.get("data").and_then(|d| d.as_array()) else {
        return Vec::new();
    };
    data.iter()
        .filter_map(|m| m.get("id").and_then(|id| id.as_str()))
        .map(|id| LocalDiscoveredModel {
            provider_id: "lmstudio-local".into(),
            id: id.to_string(),
            label: format!("{id} (LM Studio)"),
            base_url: "http://127.0.0.1:1234/v1".into(),
        })
        .collect()
}

#[tauri::command]
pub async fn providers_discover_local() -> Result<Vec<LocalDiscoveredModel>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut found = Vec::new();
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .connect_timeout(std::time::Duration::from_millis(1500))
            .timeout(std::time::Duration::from_millis(1500))
            .build()
            .map_err(|e| format!("http client error: {e}"))?;
        if let Ok(resp) = client.get("http://127.0.0.1:11434/api/tags").send() {
            if resp.status().is_success() {
                if let Ok(body) = resp.text() {
                    found.extend(parse_ollama_tags_json(&body));
                }
            }
        }
        if let Ok(resp) = client.get("http://127.0.0.1:1234/v1/models").send() {
            if resp.status().is_success() {
                if let Ok(body) = resp.text() {
                    found.extend(parse_lmstudio_models_json(&body));
                }
            }
        }
        Ok(found)
    })
    .await
    .map_err(|e| format!("local discovery task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_cli_catalog_parses_gemini_and_codex_json() {
        let gemini = r#"[{"modelId":"gemini-2.5-pro","displayName":"Gemini 2.5 Pro"},{"modelId":"gemini-2.5-flash","displayName":"Gemini 2.5 Flash"}]"#;
        let models = parse_subscription_cli_models("gemini-sub", "Gemini", gemini).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-2.5-flash");

        let codex = r#"{"models":[{"slug":"gpt-5","display_name":"GPT-5"},{"slug":"gpt-5-mini","display_name":"GPT-5 mini"}]}"#;
        let models = parse_subscription_cli_models("codex-sub", "Codex", codex).unwrap();
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["gpt-5", "gpt-5-mini"]);
    }

    #[test]
    fn subscription_catalog_retains_one_extra_item_to_report_truncation() {
        let models: Vec<_> = (0..MAX_MODELS_PER_PROVIDER + 2)
            .map(|i| json!({ "slug": format!("model-{i}") }))
            .collect();
        let parsed = parse_subscription_cli_models("codex-sub", "Codex", &json!({ "models": models }).to_string()).unwrap();
        assert_eq!(parsed.len(), MAX_MODELS_PER_PROVIDER + 1);
    }

    #[test]
    fn subscription_catalog_excludes_hidden_and_unrelated_models() {
        let raw = r#"{"models":[{"slug":"visible","visibility":"list"},{"slug":"hidden","visibility":"hide"},{"slug":"--bad"}]}"#;
        let models = parse_subscription_cli_models("codex-sub", "Codex", raw).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "visible");
        assert!(is_opencode_catalog_model("opencode/big-pickle"));
        assert!(is_opencode_catalog_model("opencode-go/kimi-k3"));
        assert!(!is_opencode_catalog_model("openrouter/other-model"));
    }

    #[test]
    fn subscription_cli_catalog_rejects_empty_or_non_json_output() {
        assert!(parse_subscription_cli_models("codex-sub", "Codex", "Signed out").is_err());
        assert!(parse_subscription_cli_models("gemini-sub", "Gemini", r#"{"models":[]}"#).is_err());
    }

    #[test]
    fn opencode_catalog_and_session_use_current_endpoints() {
        let base = "https://opencode.ai/inference/go/openai/v1";
        assert!(validate_opencode_model(base, "big-pickle").is_err());
        assert!(validate_opencode_model(base, "gpt-5.4-mini").is_ok());
        let header = opencode_session_header(base, "session-a").unwrap();
        assert_eq!(header.0, "x-opencode-session");
        assert_eq!(Some(header.clone()), opencode_session_header(base, "session-a"));
        assert_ne!(Some(header), opencode_session_header(base, "session-b"));
        assert!(opencode_session_header("https://example.com/v1", "session-a").is_none());
        let list = r#"{"data":[{"id":"big-pickle","type":"chat"},{"id":"paid","type":"chat"},{"id":"image","type":"image"},{"id":"free","type":"chat","cost":{"text":{"input":{"price":0},"output":{"price":0}}}}]}"#;
        let models = parse_models_response("opencode-zen", "OpenCode", list).unwrap();
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["paid"]);
    }

    #[test]
    fn base_url_allows_https_and_loopback_http_only() {
        assert_eq!(
            validate_base_url("https://api.openai.com/v1/").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            validate_base_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert!(validate_base_url("http://localhost:1234/v1").is_ok());
        assert!(validate_base_url("http://[::1]:11434/v1").is_ok());
        assert!(validate_base_url("http://api.openai.com/v1").is_err());
        assert!(validate_base_url("https://user:pass@api.openai.com/v1").is_err());
        assert!(validate_base_url("ftp://example.com").is_err());
    }

    #[test]
    fn secret_ref_rejects_raw_api_keys() {
        assert!(validate_secret_ref("anthropic_api_key").is_ok());
        assert!(validate_secret_ref("provider_my_llm_api_key").is_ok());
        assert!(validate_secret_ref("task_api_key").is_ok());
        assert!(validate_secret_ref("desk_key").is_ok());
        assert!(validate_secret_ref("sk-proj-1234567890").is_err());
        assert!(validate_secret_ref("sk_1234567890").is_err());
        assert!(validate_secret_ref("ghp_1234567890").is_err());
        assert!(validate_secret_ref("has spaces").is_err());
    }

    #[test]
    fn cli_bin_blocks_paths_and_shell_metachars() {
        assert_eq!(validate_cli_bin("claude").unwrap(), "claude");
        assert!(validate_cli_bin("/bin/sh").is_err());
        assert!(validate_cli_bin("claude;whoami").is_err());
        assert!(validate_cli_bin("codex && id").is_err());
    }

    #[test]
    fn normalize_custom_provider_validates_and_never_stores_keys() {
        let cfg = normalize_custom_input(CustomProviderInput {
            id: "acme-custom-api".into(),
            label: "Acme LLM API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.acme-llm.example/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: Some("ACME_API_KEY".into()),
            login_command: None,
            model_hint: Some("acme-chat".into()),
        })
        .unwrap();
        assert_eq!(cfg.secret_name.as_deref(), Some("provider_acme-custom-api_api_key"));
        assert!(cfg.custom);

        let serialized = serde_json::to_string(&cfg).unwrap();
        assert!(!serialized.contains("sk-"));
    }

    #[test]
    fn custom_provider_rejects_builtin_id_collision() {
        let err = normalize_custom_input(CustomProviderInput {
            id: "openai-api".into(),
            label: "Fake".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://example.com/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: None,
        })
        .unwrap_err();
        assert!(err.contains("reserved"));
    }

    #[test]
    fn parse_models_response_handles_openai_gemini_and_ollama() {
        let oai = r#"{"data":[{"id":"paid/model","name":"Paid"},{"id":"kilo-auto/free","name":"Kilo Auto","pricing":{"prompt":"0","completion":"0"}}]}"#;
        let list = parse_models_response("openrouter-api", "OpenRouter API", oai).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].free && list[0].id == "kilo-auto/free");

        let gem = r#"{"models":[{"name":"models/gemini-2.5-flash","displayName":"Gemini 2.5 Flash"}]}"#;
        let gl = parse_models_response("gemini-api", "Google Gemini API", gem).unwrap();
        assert_eq!(gl[0].id, "gemini-2.5-flash");
        assert_eq!(gl[0].name, "Gemini 2.5 Flash");

        let ollama = r#"{"models":[{"name":"llama3.1:latest"}]}"#;
        let ol = parse_models_response("ollama-local", "Ollama (Local)", ollama).unwrap();
        assert_eq!(ol[0].id, "llama3.1:latest");
        assert!(ol[0].free);
    }

    #[test]
    fn parse_models_response_handles_bare_array_and_generation_methods() {
        let bare = r#"[{"id":"custom/model-a","name":"Model A"},{"id":"custom/model-b:free"}]"#;
        let list = parse_models_response("custom-api", "Custom", bare).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].free && list[0].id == "custom/model-b:free");

        let gem = r#"{"models":[
            {"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","supportedGenerationMethods":["generateContent"]},
            {"name":"models/text-embedding-004","displayName":"Embedding","supportedGenerationMethods":["embedContent"]},
            {"id":"alt-model-id","displayName":"Alt Model"}
        ]}"#;
        let gl = parse_models_response("gemini-api", "Google Gemini API", gem).unwrap();
        assert_eq!(gl.len(), 2);
        assert!(gl.iter().any(|m| m.id == "gemini-2.5-pro"));
        assert!(gl.iter().any(|m| m.id == "alt-model-id"));
        assert!(!gl.iter().any(|m| m.id == "text-embedding-004"));
    }

    #[test]
    fn parse_models_response_preserves_over_200_models_and_sorts_before_truncating() {
        let mut entries = Vec::new();
        for i in 0..250 {
            entries.push(format!(r#"{{"id":"vendor/model-{i:03}","name":"Model {i:03}"}}"#));
        }
        let body = format!(r#"{{"data":[{}]}}"#, entries.join(","));
        let list = parse_models_response("openrouter-api", "OpenRouter API", &body).unwrap();
        assert_eq!(list.len(), 250);

        let mut big = Vec::new();
        for i in 0..(MAX_MODELS_PER_PROVIDER + 25) {
            big.push(format!(r#"{{"id":"vendor/paid-{i:04}","name":"Paid {i:04}"}}"#));
        }
        big.push(r#"{"id":"vendor/late-free:free","name":"Late Free"}"#.to_string());
        let big_body = format!(r#"{{"data":[{}]}}"#, big.join(","));
        let big_list = parse_models_response("openrouter-api", "OpenRouter API", &big_body).unwrap();
        assert_eq!(big_list.len(), MAX_MODELS_PER_PROVIDER);
        assert!(big_list[0].free && big_list[0].id == "vendor/late-free:free");
    }

    #[test]
    fn parse_models_response_detects_free_models_across_pricing_and_flag_shapes() {
        let body = r#"{
            "data": [
                {"id":"paid/a","name":"Paid A","pricing":{"prompt":"0.01","completion":"0.02"}},
                {"id":"free/by-io","name":"Zero IO","pricing":{"input":0,"output":0}},
                {"id":"free/by-flag","name":"Flagged","is_free":true},
                {"id":"vendor/model:free","name":"Tagged Free"},
                {"id":"vendor/free/m1","name":"Slash Free"}
            ]
        }"#;
        let list = parse_models_response("openrouter-api", "OpenRouter", body).unwrap();
        assert_eq!(list.iter().filter(|m| m.free).count(), 4);
        assert!(!list.last().unwrap().free);
        assert_eq!(list.last().unwrap().id, "paid/a");

        let lm = parse_models_response("lmstudio-local", "LM Studio", r#"{"data":[{"id":"qwen"}]}"#).unwrap();
        assert!(lm[0].free);
    }

    #[test]
    fn public_catalog_providers_include_openrouter_and_kilocode() {
        assert!(is_public_model_catalog_provider("openrouter-api"));
        assert!(is_public_model_catalog_provider("kilocode-api"));
        assert!(!is_public_model_catalog_provider("openai-api"));
    }

    #[test]
    fn models_url_for_provider_uses_high_limits_and_ollama_tags() {
        assert_eq!(
            models_url_for_provider("anthropic-api", "https://api.anthropic.com/v1"),
            "https://api.anthropic.com/v1/models?limit=1000"
        );
        assert_eq!(
            models_url_for_provider("gemini-api", "https://generativelanguage.googleapis.com/v1beta"),
            "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
        );
        assert_eq!(
            models_url_for_provider("ollama-local", "http://127.0.0.1:11434/v1"),
            "http://127.0.0.1:11434/api/tags"
        );
        assert_eq!(
            models_url_for_provider("openrouter-api", "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/models"
        );
    }

    fn assert_price(p: ModelPricing, input: f64, output: f64) {
        assert!(
            (p.input_per_1m - input).abs() < 1e-9 && (p.output_per_1m - output).abs() < 1e-9,
            "expected {input}/{output} per 1M, got {}/{}",
            p.input_per_1m,
            p.output_per_1m
        );
    }

    // ---- #313 per-model pricing ----

    #[test]
    fn free_models_cost_zero_for_local_or_free_ids() {
        let catalog = BTreeMap::new();
        assert_price(resolve_model_pricing("kilo", "kilo-auto/free", &catalog), 0.0, 0.0);
        assert_price(
            resolve_model_pricing("openrouter-api", "meta-llama/llama-3.3-70b:free", &catalog),
            0.0,
            0.0,
        );
        assert_price(
            resolve_model_pricing("openrouter-api", "vendor/model-free", &catalog),
            0.0,
            0.0,
        );
        assert_price(resolve_model_pricing("ollama-local", "llama3.1", &catalog), 0.0, 0.0);
        assert_price(resolve_model_pricing("lmstudio-local", "qwen", &catalog), 0.0, 0.0);
        assert_eq!(ModelPricing::free().cost_usd(12_345, 67_890), 0.0);
    }

    #[test]
    fn catalog_pricing_overrides_static_fallback_and_parses_per_token_units() {
        let body = r#"{
            "data": [
                {"id":"anthropic/claude-sonnet-4","name":"Claude Sonnet 4",
                 "pricing":{"prompt":"0.000003","completion":"0.000015"}},
                {"id":"openai/gpt-4.1-mini","name":"GPT 4.1 Mini",
                 "pricing":{"prompt":"0.0000001","completion":"0.0000004"}},
                {"id":"kilo-auto/free","name":"Auto Free",
                 "pricing":{"prompt":"0","completion":"0"}}
            ]
        }"#;
        let (items, catalog, truncated) =
            parse_models_response_with_pricing("openrouter-api", "OpenRouter API", body).unwrap();
        assert!(!truncated);
        assert_eq!(items.len(), 3);
        let key = normalize_pricing_key("openrouter-api", "anthropic/claude-sonnet-4");
        assert_price(catalog[&key], 3.0, 15.0);

        // Catalog wins over the Anthropic static fallback when present.
        let catalog_override = BTreeMap::from([(
            normalize_pricing_key("openrouter-api", "anthropic/claude-sonnet-4"),
            ModelPricing::new(2.5, 10.0),
        )]);
        let priced = resolve_model_pricing(
            "openrouter-api",
            "anthropic/claude-sonnet-4",
            &catalog_override,
        );
        assert_price(priced, 2.5, 10.0);
        assert_eq!(priced.cost_usd(1_000_000, 1_000_000), 12.5);

        // Kilo sentinel "-1" is treated as unknown rather than a negative rate.
        let kilo = r#"{"data":[{"id":"unknown/priced","pricing":{"prompt":"-1","completion":"-1"}}]}"#;
        let (_, kilo_pricing, _) =
            parse_models_response_with_pricing("kilocode-api", "Kilo", kilo).unwrap();
        assert!(!kilo_pricing.contains_key(&normalize_pricing_key("kilocode-api", "unknown/priced")));
    }

    #[test]
    fn static_fallback_covers_openai_anthropic_and_gemini() {
        let catalog = BTreeMap::new();
        assert_price(
            resolve_model_pricing("openai-api", "gpt-4.1-mini", &catalog),
            0.40,
            1.60,
        );
        assert_price(
            resolve_model_pricing("openai-api", "gpt-4.1", &catalog),
            2.00,
            8.00,
        );
        assert_price(
            resolve_model_pricing("openai-api", "gpt-5-mini", &catalog),
            0.25,
            2.00,
        );
        assert_price(
            resolve_model_pricing("anthropic-api", "claude-sonnet-4", &catalog),
            3.00,
            15.00,
        );
        assert_price(
            resolve_model_pricing("anthropic-api", "claude-opus-4", &catalog),
            15.00,
            75.00,
        );
        assert_price(
            resolve_model_pricing("anthropic-api", "claude-haiku-4", &catalog),
            0.80,
            4.00,
        );
        assert_price(
            resolve_model_pricing("gemini-api", "gemini-2.5-flash", &catalog),
            0.30,
            2.50,
        );
        assert_price(
            resolve_model_pricing("gemini-api", "gemini-2.5-pro", &catalog),
            1.25,
            10.00,
        );
        // Unknown model uses the conservative default rather than the old flat rate.
        assert_price(
            resolve_model_pricing("custom-api", "some-unknown-model", &catalog),
            DEFAULT_INPUT_PER_1M,
            DEFAULT_OUTPUT_PER_1M,
        );
        // models/ prefix from Gemini catalog IDs still resolves.
        assert_price(
            resolve_model_pricing("gemini-api", "models/gemini-2.5-flash", &catalog),
            0.30,
            2.50,
        );
    }

    #[test]
    fn pricing_parses_numeric_and_string_catalog_values_only_when_valid() {
        let entry = serde_json::json!({"pricing":{"prompt":0.000001,"completion":"0.000002"}});
        assert_price(parse_catalog_pricing("openrouter-api", &entry).unwrap(), 1.0, 2.0);
        let negative = serde_json::json!({"pricing":{"prompt":"-1","completion":"0"}});
        assert!(parse_catalog_pricing("kilocode-api", &negative).is_none());
        let missing = serde_json::json!({"pricing":{"prompt":"0"}});
        assert!(parse_catalog_pricing("openrouter-api", &missing).is_none());
        let bad = serde_json::json!({"pricing":{"prompt":"nan","completion":"0"}});
        assert!(parse_catalog_pricing("openrouter-api", &bad).is_none());
        // Chutes exposes per-1M values directly, not per-token.
        let chutes = serde_json::json!({"pricing":{"prompt":0.1,"completion":0.32}});
        assert_price(parse_catalog_pricing("chutes-api", &chutes).unwrap(), 0.1, 0.32);
        // Unknown provider pricing shapes are ignored instead of mis-scaled.
        let other = serde_json::json!({"pricing":{"prompt":0.5,"completion":1.5}});
        assert!(parse_catalog_pricing("groq-api", &other).is_none());
    }

    // ---- #312 provider catalog shapes, auth headers, caps and status contract ----

    #[test]
    fn openai_compatible_provider_shapes_preserve_identity_and_free_badges() {
        let body = r#"{
            "object": "list",
            "data": [
                {"id":"model-paid","object":"model","created":1700000000,"owned_by":"provider"},
                {"id":"model-free:free","object":"model","created":1700000000,"owned_by":"provider"},
                {"id":"flagged-free","object":"model","free":true}
            ]
        }"#;
        for (provider_id, label) in [
            ("chutes-api", "Chutes AI"),
            ("groq-api", "Groq"),
            ("deepseek-api", "DeepSeek"),
            ("mistral-api", "Mistral AI"),
            ("together-api", "Together AI"),
            ("fireworks-api", "Fireworks AI"),
            ("perplexity-api", "Perplexity AI"),
            ("xai-api", "xAI (Grok)"),
            ("tokenharbor-api", "Token Harbor"),
        ] {
            let models = parse_models_response(provider_id, label, body).unwrap();
            assert_eq!(models.len(), 3, "{provider_id}");
            assert!(models.iter().all(|m| m.provider_id == provider_id && m.provider_label == label));
            assert_eq!(models.iter().filter(|m| m.free).count(), 2, "{provider_id}");
            assert_eq!(models.iter().filter(|m| !m.free).map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["model-paid"], "{provider_id}");
        }
    }

    #[test]
    fn gemini_provider_shape_filters_non_generation_models_and_strips_prefix() {
        let body = r#"{"models":[
            {"name":"models/gemini-2.5-flash","displayName":"Gemini 2.5 Flash","supportedGenerationMethods":["generateContent","countTokens"]},
            {"name":"models/gemini-embedding-001","displayName":"Embedding","supportedGenerationMethods":["embedContent"]},
            {"name":"models/gemini-2.5-flash-image","displayName":"Flash Image","supportedGenerationMethods":[]}
        ]}"#;
        let models = parse_models_response("gemini-api", "Google Gemini API", body).unwrap();
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert!(ids.contains(&"gemini-2.5-flash"));
        assert!(ids.contains(&"gemini-2.5-flash-image"));
        assert!(!ids.contains(&"gemini-embedding-001"));
        assert!(models.iter().all(|m| m.provider_id == "gemini-api"));
    }

    #[test]
    fn auth_headers_match_provider_requirements() {
        for id in [
            "chutes-api",
            "groq-api",
            "deepseek-api",
            "mistral-api",
            "together-api",
            "fireworks-api",
            "perplexity-api",
            "xai-api",
            "tokenharbor-api",
        ] {
            let headers = models_auth_headers(id, Some("test-key")).unwrap();
            assert_eq!(headers, vec![("Authorization", "Bearer test-key".to_string())], "{id}");
            assert!(models_auth_headers(id, None).unwrap().is_empty());
        }

        let anthropic = models_auth_headers("anthropic-api", Some("test-key")).unwrap();
        assert_eq!(
            anthropic,
            vec![
                ("x-api-key", "test-key".to_string()),
                ("anthropic-version", "2023-06-01".to_string())
            ]
        );
        assert_eq!(
            models_auth_headers("anthropic-api", None).unwrap_err(),
            "Missing Anthropic key"
        );

        let gemini = models_auth_headers("gemini-api", Some("test-key")).unwrap();
        assert_eq!(gemini, vec![("x-goog-api-key", "test-key".to_string())]);
        assert_eq!(
            models_auth_headers("gemini-api", None).unwrap_err(),
            "Missing Gemini key"
        );
    }

    #[test]
    fn missing_key_for_keyed_provider_is_actionable_and_secret_free() {
        let cfg = ProviderConfig {
            id: "groq-api".into(),
            label: "Groq".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.groq.com/openai/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: None,
            protocol: None,
            enabled: true,
            custom: false,
        };
        let err = fetch_models_for_provider(&cfg, None).unwrap_err();
        assert_eq!(err, "Missing API key");
    }

    #[test]
    fn models_urls_for_added_providers_use_openai_compatible_models_endpoint() {
        for (id, base) in [
            ("chutes-api", "https://llm.chutes.ai/v1"),
            ("groq-api", "https://api.groq.com/openai/v1"),
            ("deepseek-api", "https://api.deepseek.com"),
            ("mistral-api", "https://api.mistral.ai/v1"),
            ("together-api", "https://api.together.xyz/v1"),
            ("fireworks-api", "https://api.fireworks.ai/inference/v1"),
            ("perplexity-api", "https://api.perplexity.ai"),
            ("xai-api", "https://api.x.ai/v1"),
            ("tokenharbor-api", "https://tokenharbor.ai/v1"),
        ] {
            assert_eq!(models_url_for_provider(id, base), format!("{base}/models"), "{id}");
        }
    }

    #[test]
    fn http_model_errors_are_actionable_and_secret_free() {
        let unauthorized = models_http_error_message("Groq", reqwest::StatusCode::UNAUTHORIZED);
        assert!(unauthorized.contains("Groq"));
        assert!(unauthorized.contains("401"));
        assert!(unauthorized.contains("Check the key"));
        let not_found = models_http_error_message("Perplexity AI", reqwest::StatusCode::NOT_FOUND);
        assert!(not_found.contains("Perplexity AI"));
        assert!(not_found.contains("does not expose a /models endpoint"));
        assert!(not_found.contains("Enter a model ID manually"));
        let rate = models_http_error_message("Chutes AI", reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert!(rate.contains("rate-limited"));
        let secret = "sk-super-secret-value";
        for msg in [unauthorized, not_found, rate] {
            assert!(!msg.contains(secret));
        }
    }

    #[test]
    fn provider_cap_marks_catalog_truncated_and_total_cap_is_incomplete() {
        let mut big = Vec::new();
        for i in 0..(MAX_MODELS_PER_PROVIDER + 5) {
            big.push(format!(r#"{{"id":"vendor/model-{i:04}"}}"#));
        }
        let body = format!(r#"{{"data":[{}]}}"#, big.join(","));
        let (models, _, truncated) =
            parse_models_response_with_pricing("groq-api", "Groq", &body).unwrap();
        assert_eq!(models.len(), MAX_MODELS_PER_PROVIDER);
        assert!(truncated);

        let result = ModelCatalogResult {
            models: vec![],
            statuses: vec![
                ProviderCatalogStatus {
                    provider_id: "groq-api".into(),
                    provider_label: "Groq".into(),
                    ok: true,
                    model_count: MAX_MODELS_PER_PROVIDER,
                    error: None,
                    truncated: true,
                },
                ProviderCatalogStatus {
                    provider_id: "xai-api".into(),
                    provider_label: "xAI (Grok)".into(),
                    ok: false,
                    model_count: 0,
                    error: Some("HTTP model list failed (401 Unauthorized)".into()),
                    truncated: false,
                },
            ],
            incomplete: true,
        };
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["incomplete"], true);
        assert_eq!(json["statuses"][0]["providerId"], "groq-api");
        assert_eq!(json["statuses"][0]["modelCount"], MAX_MODELS_PER_PROVIDER);
        assert_eq!(json["statuses"][0]["truncated"], true);
        assert_eq!(json["statuses"][1]["ok"], false);
        assert_eq!(
            json["statuses"][1]["error"],
            "HTTP model list failed (401 Unauthorized)"
        );
        assert_eq!(MAX_MODELS_TOTAL / MAX_MODELS_PER_PROVIDER, 5);
    }

    #[test]
    fn custom_and_tokenharbor_catalog_parsing_and_hint_fallback_work() {
        assert_eq!(
            models_url_for_provider("tokenrouter", "https://api.tokenrouter.example/v1/models"),
            "https://api.tokenrouter.example/v1/models"
        );
        let nested = r#"{"data":{"models":[{"id":"router/model-a:free","name":"Model A Free"}]}}"#;
        let parsed = parse_models_response("tokenrouter", "TokenRouter", nested).unwrap();
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].free);

        let items_shape = r#"{"items":[{"id":"th-gpt-4.1","name":"TH GPT 4.1"}]}"#;
        let parsed2 = parse_models_response("tokenharbor-api", "Token Harbor", items_shape).unwrap();
        assert_eq!(parsed2.len(), 1);

        let cfg = ProviderConfig {
            id: "tokenharbor-api".into(),
            label: "Token Harbor".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://tokenharbor.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("tokenharbor_api_key".into()),
            env_var: None,
            login_command: None,
            model_hint: Some("gpt-4.1".into()),
            protocol: None,
            enabled: true,
            custom: false,
        };
        let fb = model_hint_fallback_item(&cfg).unwrap();
        assert_eq!(fb.provider_id, "tokenharbor-api");
        assert_eq!(fb.id, "gpt-4.1");
    }

    #[test]
    fn optional_local_and_cli_catalog_noise_predicate_works() {
        assert!(is_optional_global_catalog_skip(true, "connection refused"));
        assert!(is_optional_global_catalog_skip(false, "CLI not found on PATH"));
        assert!(is_optional_global_catalog_skip(
            false,
            "This provider does not expose a supported non-interactive model catalog"
        ));
        assert!(!is_optional_global_catalog_skip(false, "Missing API key"));
        assert!(!is_optional_global_catalog_skip(false, "Token Harbor model list failed (401 Unauthorized)"));
    }

    #[test]
    fn allowlisted_cli_login_spec_permits_only_known_subscription_providers() {
        assert_eq!(allowlisted_cli_login_spec("codex-sub"), Some(("codex", &["login"][..])));
        assert_eq!(allowlisted_cli_login_spec("claude-sub"), Some(("claude", &["auth", "login"][..])));
        assert_eq!(allowlisted_cli_login_spec("gemini-sub"), Some(("gemini", &[][..])));
        assert_eq!(allowlisted_cli_login_spec("opencode-sub"), Some(("opencode", &["auth", "login"][..])));
        assert!(allowlisted_cli_login_spec("openai-api").is_none());
        assert!(allowlisted_cli_login_spec("custom-evil").is_none());
        assert!(allowlisted_cli_login_spec("").is_none());
    }

    #[test]
    fn summarize_provider_capabilities_classifies_cli_local_and_api() {
        let all = default_providers();
        let codex = all.iter().find(|p| p.id == "codex-sub").expect("codex-sub");
        let codex_cap = summarize_provider_capabilities(codex);
        assert!(codex_cap.is_cli && !codex_cap.is_local && codex_cap.supports_reasoning_effort);
        let openai = all.iter().find(|p| p.id == "openai-api").expect("openai-api");
        let openai_cap = summarize_provider_capabilities(openai);
        assert!(!openai_cap.is_cli && !openai_cap.is_local && openai_cap.supports_reasoning_effort);
        let ollama = all.iter().find(|p| p.id == "ollama-local").expect("ollama-local");
        let ollama_cap = summarize_provider_capabilities(ollama);
        assert!(ollama_cap.is_local && !ollama_cap.is_cli);
    }

    #[test]
    fn cli_probe_cache_caches_and_clears_cleanly() {
        clear_cli_probe_cache();
        let _ = cli_on_path("kova-nonexistent-cli-test");
        assert!(cli_probe_cache()
            .lock()
            .unwrap()
            .contains_key("kova-nonexistent-cli-test"));
        clear_cli_probe_cache();
        assert!(!cli_probe_cache()
            .lock()
            .unwrap()
            .contains_key("kova-nonexistent-cli-test"));
    }

    #[test]
    fn parse_ollama_and_lmstudio_local_discovery_json() {
        let ollama = r#"{"models":[{"name":"qwen2.5-coder:7b"},{"name":"llama3.2:3b"}]}"#;
        let parsed_o = parse_ollama_tags_json(ollama);
        assert_eq!(parsed_o.len(), 2);
        assert_eq!(parsed_o[0].provider_id, "ollama-local");
        assert_eq!(parsed_o[0].id, "qwen2.5-coder:7b");

        let lm = r#"{"data":[{"id":"deepseek-coder-v2-lite"}]}"#;
        let parsed_l = parse_lmstudio_models_json(lm);
        assert_eq!(parsed_l.len(), 1);
        assert_eq!(parsed_l[0].provider_id, "lmstudio-local");
        assert_eq!(parsed_l[0].id, "deepseek-coder-v2-lite");

        assert!(parse_ollama_tags_json("not json").is_empty());
        assert!(parse_lmstudio_models_json("{}").is_empty());
    }

    #[test]
    fn lookup_provider_prefers_exact_match_over_prefix() {
        let mut list = default_providers();
        list.push(ProviderConfig {
            id: "opencode".into(),
            label: "Exact OpenCode".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://exact.example.com/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: None,
            protocol: Some("openai".into()),
            enabled: true,
            custom: true,
        });
        let found = lookup_provider_in_list(&list, "opencode").unwrap();
        assert_eq!(found.id, "opencode");
        assert_eq!(found.label, "Exact OpenCode");
    }

    #[test]
    fn config_custom_providers_merge_and_dedupe() {
        let mut list = default_providers();
        let before = list.len();
        merge_config_custom_providers(
            &mut list,
            vec![
                crate::config::CustomProviderConfig {
                    id: "openai-api".into(), // collides with built-in
                    label: "Shadow".into(),
                    base_url: "https://shadow.example.com/v1".into(),
                    ..Default::default()
                },
                crate::config::CustomProviderConfig {
                    id: "my-local-gateway".into(),
                    label: "My Gateway".into(),
                    base_url: "https://gw.example.com/v1".into(),
                    protocol: Some("openai".into()),
                    vault_key_ref: Some("my_gw_key".into()),
                    default_model: Some("gw-model-1".into()),
                    models: vec!["gw-model-1".into()],
                    headers: BTreeMap::new(),
                    ..Default::default()
                },
            ],
        );
        assert_eq!(list.len(), before + 1);
        let gw = list.iter().find(|p| p.id == "my-local-gateway").unwrap();
        assert_eq!(gw.protocol.as_deref(), Some("openai"));
        assert_eq!(gw.secret_name.as_deref(), Some("my_gw_key"));
        assert_eq!(gw.model_hint.as_deref(), Some("gw-model-1"));
    }
}
