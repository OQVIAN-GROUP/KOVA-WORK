//! Workspace/user JSON project-config support (Issue #441).
//!
//! Reads read-only `provider`, `agent`, and `permission` blocks from compatible
//! project config files (KOVA, Claude Code, OpenCode) and merges them with the
//! typed KOVA settings. Existing `~/.kova/config.json` settings are never
//! rewritten by this module.

use crate::config::CustomProviderConfig;
use crate::governor::PermissionRules;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

const MAX_PROJECT_CONFIG_BYTES: u64 = 1024 * 1024;
const MAX_PROJECT_PROVIDERS: usize = 32;
const MAX_PROJECT_AGENTS: usize = 64;
const MAX_PROJECT_PERMISSION_RULES: usize = 512;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectProviderConfig {
    pub id: String,
    pub label: String,
    pub base_url: Option<String>,
    pub protocol: Option<String>,
    pub default_model: Option<String>,
    /// Alias -> upstream model id mapping.
    pub models: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
    pub vault_key_ref: Option<String>,
    pub env_var: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectAgentConfig {
    pub name: String,
    pub prompt: String,
    pub model: Option<String>,
    pub temperature: Option<f64>,
    pub allowed_tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
    pub permission_mode: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectPermissionConfig {
    pub allow: Vec<String>,
    pub ask: Vec<String>,
    pub deny: Vec<String>,
}

impl ProjectPermissionConfig {
    pub fn to_rules(&self) -> PermissionRules {
        PermissionRules {
            allow: self.allow.clone(),
            ask: self.ask.clone(),
            deny: self.deny.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectLspServerConfig {
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectLspConfig {
    pub enabled: Option<bool>,
    pub servers: BTreeMap<String, ProjectLspServerConfig>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectConfig {
    pub providers: BTreeMap<String, ProjectProviderConfig>,
    pub agents: BTreeMap<String, ProjectAgentConfig>,
    pub permission: ProjectPermissionConfig,
    pub lsp: ProjectLspConfig,
}

impl ProjectConfig {
    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
            && self.agents.is_empty()
            && self.permission == ProjectPermissionConfig::default()
            && self.lsp == ProjectLspConfig::default()
    }

    /// Layer `other` on top of `self`: user config first, workspace config last.
    pub fn merge_from(&mut self, other: &ProjectConfig) {
        for (id, incoming) in &other.providers {
            let slot = self
                .providers
                .entry(id.clone())
                .or_insert_with(|| ProjectProviderConfig {
                    id: id.clone(),
                    ..Default::default()
                });
            if !incoming.label.trim().is_empty() {
                slot.label = incoming.label.clone();
            }
            if incoming.base_url.is_some() {
                slot.base_url = incoming.base_url.clone();
            }
            if incoming.protocol.is_some() {
                slot.protocol = incoming.protocol.clone();
            }
            if incoming.default_model.is_some() {
                slot.default_model = incoming.default_model.clone();
            }
            if incoming.vault_key_ref.is_some() {
                slot.vault_key_ref = incoming.vault_key_ref.clone();
            }
            if incoming.env_var.is_some() {
                slot.env_var = incoming.env_var.clone();
            }
            slot.models.extend(incoming.models.clone());
            slot.headers.extend(incoming.headers.clone());
            slot.env.extend(incoming.env.clone());
        }
        for (name, incoming) in &other.agents {
            let key = name.to_ascii_lowercase();
            let slot = self
                .agents
                .entry(key)
                .or_insert_with(|| ProjectAgentConfig {
                    name: incoming.name.clone(),
                    ..Default::default()
                });
            if !incoming.name.trim().is_empty() {
                slot.name = incoming.name.clone();
            }
            if !incoming.prompt.trim().is_empty() {
                slot.prompt = incoming.prompt.clone();
            }
            if incoming.model.is_some() {
                slot.model = incoming.model.clone();
            }
            if incoming.temperature.is_some() {
                slot.temperature = incoming.temperature;
            }
            if !incoming.allowed_tools.is_empty() {
                slot.allowed_tools = incoming.allowed_tools.clone();
            }
            if !incoming.disallowed_tools.is_empty() {
                slot.disallowed_tools = incoming.disallowed_tools.clone();
            }
            if incoming.permission_mode.is_some() {
                slot.permission_mode = incoming.permission_mode.clone();
            }
        }
        for (lang, incoming) in &other.lsp.servers {
            if incoming.command.trim().is_empty() {
                continue;
            }
            self.lsp.servers.insert(lang.clone(), incoming.clone());
        }
        if other.lsp.enabled.is_some() {
            self.lsp.enabled = other.lsp.enabled;
        }
        for (src, dst) in [
            (&other.permission.allow, &mut self.permission.allow),
            (&other.permission.ask, &mut self.permission.ask),
            (&other.permission.deny, &mut self.permission.deny),
        ] {
            for rule in src {
                if !rule.trim().is_empty()
                    && !dst.iter().any(|existing| existing == rule)
                    && dst.len() < MAX_PROJECT_PERMISSION_RULES
                {
                    dst.push(rule.clone());
                }
            }
        }
    }

    /// True when a project config explicitly disables LSP integration.
    pub fn lsp_disabled(&self) -> bool {
        self.lsp.enabled == Some(false)
    }

    /// Returns a resolved `(command, args)` override for a language id
    /// (`rust`, `typescript`, `python`, ...), if the project config provides one.
    pub fn lsp_server_for_lang(&self, lang_id: &str) -> Option<(String, Vec<String>)> {
        let lang = lang_id.trim().to_ascii_lowercase();
        let server = self.lsp.servers.get(&lang)?;
        if server.command.trim().is_empty() {
            return None;
        }
        Some((server.command.clone(), server.args.clone()))
    }

    /// Loads the project config layers for `repo_root` and returns the
    /// `(command, args)` LSP server override for `lang_id`, if any.
    pub fn lsp_override_for_repo(
        repo_root: Option<&Path>,
        lang_id: &str,
    ) -> Option<(String, Vec<String>)> {
        let project = load_project_config_for_repo(repo_root, None, None);
        project.lsp_server_for_lang(lang_id)
    }
}

fn get_any<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| obj.get(*k))
}

fn string_field(obj: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    get_any(obj, keys)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn list_field(obj: &Map<String, Value>, keys: &[&str]) -> Vec<String> {
    let Some(val) = get_any(obj, keys) else {
        return Vec::new();
    };
    if let Some(arr) = val.as_array() {
        return arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
    }
    if let Some(s) = val.as_str() {
        return s
            .split([',', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
    }
    Vec::new()
}

fn valid_provider_id(raw: &str) -> Option<String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(id)
}

fn valid_agent_name(raw: &str) -> Option<String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 64 {
        return None;
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(name.to_string())
}

fn looks_like_raw_secret(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    if lower.starts_with("bearer ") || lower.contains("-----begin") {
        return true;
    }
    [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "sk-",
        "sk_live_",
        "xoxb-",
        "xoxp-",
        "glpat-",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix) || lower.contains(&format!(" {prefix}")))
}

fn valid_env_var_name(var: &str) -> bool {
    !var.is_empty()
        && var.len() <= 96
        && var.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Expands a `${VAR}` / `$VAR` template, returning `None` if the variable is
/// missing or empty. Literal text around the reference is preserved.
fn expand_env_template(raw: &str) -> Option<String> {
    let mut out = String::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '$' {
            let braced = i + 1 < chars.len() && chars[i + 1] == '{';
            let mut j = if braced { i + 2 } else { i + 1 };
            let start = j;
            while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            let name: String = chars[start..j].iter().collect();
            if braced {
                if j >= chars.len() || chars[j] != '}' || !valid_env_var_name(&name) {
                    return None;
                }
                j += 1;
            } else if !valid_env_var_name(&name) {
                out.push(chars[i]);
                i += 1;
                continue;
            }
            let value = std::env::var(&name).ok()?;
            if value.trim().is_empty() {
                return None;
            }
            out.push_str(value.trim());
            i = j;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    Some(out)
}

/// Normalizes `env:VAR`, `${VAR}`, `$VAR`, and templated references to a stored
/// reference. Non-reference values are preserved only if they do not look like
/// raw secrets.
fn normalize_env_ref(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("env:") {
        let var = rest.trim();
        return valid_env_var_name(var).then(|| format!("env:{var}"));
    }
    if trimmed.contains('$') {
        // Validate every reference in the template; keep the template intact so
        // runtime resolution happens in the child process environment.
        let mut rest = trimmed;
        let mut saw_ref = false;
        while let Some(pos) = rest.find('$') {
            let after = &rest[pos + 1..];
            let (name, consumed) = if let Some(inner) = after.strip_prefix('{') {
                let end = inner.find('}')?;
                (&inner[..end], end + 2)
            } else {
                let end = after
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(after.len());
                (&after[..end], end)
            };
            if !valid_env_var_name(name) {
                return None;
            }
            saw_ref = true;
            rest = &after[consumed..];
        }
        if saw_ref && trimmed.len() <= 512 && !trimmed.contains(['\n', '\r', '\0']) {
            return Some(trimmed.to_string());
        }
        return None;
    }
    if looks_like_raw_secret(trimmed) || trimmed.len() > 512 || trimmed.contains(['\n', '\r', '\0'])
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn parse_string_ref_map(obj: &Map<String, Value>, keys: &[&str]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(map) = get_any(obj, keys).and_then(Value::as_object) else {
        return out;
    };
    for (k, v) in map {
        let key = k.trim();
        if key.is_empty() || key.len() > 128 || key.contains(['\r', '\n', '\0']) {
            continue;
        }
        let Some(val) = v.as_str().and_then(normalize_env_ref) else {
            continue;
        };
        out.insert(key.to_string(), val);
    }
    out
}

fn parse_models_map(obj: &Map<String, Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(val) = get_any(obj, &["models", "modelMap", "model_map"]) else {
        return out;
    };
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(s) = item.as_str() {
                let id = s.trim();
                if !id.is_empty() {
                    out.insert(id.to_string(), id.to_string());
                }
            } else if let Some(m) = item.as_object() {
                let alias = string_field(m, &["alias", "name", "id"]);
                let target = string_field(m, &["model", "target", "upstream", "id"]);
                if let (Some(alias), Some(target)) = (alias, target) {
                    out.insert(alias, target);
                }
            }
        }
    } else if let Some(m) = val.as_object() {
        for (alias, target) in m {
            let alias = alias.trim();
            let target = match target {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Object(o) => string_field(o, &["id", "model", "target", "upstream"]),
                _ => None,
            };
            if let (false, Some(target)) = (alias.is_empty(), target) {
                if !target.is_empty() {
                    out.insert(alias.to_string(), target);
                }
            }
        }
    }
    out
}

fn parse_provider_entry(id: &str, entry: &Value) -> Option<ProjectProviderConfig> {
    let id = valid_provider_id(id)?;
    let obj = entry.as_object()?;
    let base_url = string_field(
        obj,
        &[
            "baseUrl", "baseURL", "base_url", "url", "endpoint", "apiBase",
        ],
    );
    let env_var = string_field(obj, &["envVar", "env_var", "apiKeyEnv", "api_key_env"])
        .map(|v| v.trim_start_matches("env:").to_string());
    let mut env = parse_string_ref_map(obj, &["env", "environment", "envRefs", "env_refs"]);
    if let Some(ev) = &env_var {
        env.entry("API_KEY".to_string())
            .or_insert_with(|| format!("env:{ev}"));
    }
    Some(ProjectProviderConfig {
        id: id.clone(),
        label: string_field(obj, &["label", "name"]).unwrap_or(id),
        base_url,
        protocol: string_field(obj, &["protocol", "api", "type"]),
        default_model: string_field(obj, &["defaultModel", "default_model", "model"]),
        models: parse_models_map(obj),
        headers: parse_string_ref_map(obj, &["headers", "header"]),
        env,
        vault_key_ref: string_field(
            obj,
            &["vaultKeyRef", "vault_key_ref", "secretName", "secret_name"],
        ),
        env_var,
    })
}

fn parse_providers(val: &Value, out: &mut BTreeMap<String, ProjectProviderConfig>) {
    match val {
        Value::Object(map) => {
            // A single provider object with `baseUrl`/`url` is also accepted.
            if get_any(map, &["baseUrl", "baseURL", "base_url", "url", "endpoint"]).is_some()
                && get_any(map, &["id", "name"]).is_some()
            {
                if let Some(id) = string_field(map, &["id", "name"]) {
                    if let Some(p) = parse_provider_entry(&id, val) {
                        out.insert(p.id.clone(), p);
                    }
                }
                return;
            }
            for (id, entry) in map {
                if out.len() >= MAX_PROJECT_PROVIDERS {
                    break;
                }
                if let Some(p) = parse_provider_entry(id, entry) {
                    out.insert(p.id.clone(), p);
                } else if let Some(inner) = entry.as_object() {
                    // Compatibility with `{ "provider": { "custom": { "id": "...", ... } } }`.
                    if let Some(inner_id) = string_field(inner, &["id", "name"]) {
                        if let Some(p) = parse_provider_entry(&inner_id, entry) {
                            out.insert(p.id.clone(), p);
                        }
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let Some(id) = string_field(obj, &["id", "name"]) else {
                    continue;
                };
                if let Some(p) = parse_provider_entry(&id, item) {
                    out.insert(p.id.clone(), p);
                }
            }
        }
        _ => {}
    }
}

fn parse_lsp_server_entry(key: &str, entry: &Value) -> Option<ProjectLspServerConfig> {
    let key = key.trim();
    if key.is_empty() || key.len() > 128 {
        return None;
    }
    let obj = entry.as_object()?;
    let command = string_field(obj, &["command", "bin", "cmd", "executable"])?;
    if command.trim().is_empty() {
        return None;
    }
    let args = list_field(obj, &["args", "arguments", "flags"]);
    Some(ProjectLspServerConfig { command, args })
}

fn parse_lsp(val: &Value, out: &mut ProjectLspConfig) {
    let Some(map) = val.as_object() else {
        return;
    };
    let mut servers_map: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(Value::Object(m)) =
        get_any(map, &["servers", "languageServers", "language_servers"])
    {
        for (k, item) in m {
            servers_map.insert(k.clone(), item.clone());
        }
    }
    for (k, v) in map {
        if !matches!(
            k.as_str(),
            "enabled" | "servers" | "languageServers" | "language_servers"
        ) {
            servers_map.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in servers_map {
        if let Some(s) = parse_lsp_server_entry(&k, &v) {
            out.servers.insert(k, s);
        }
    }
    if let Some(v) = get_any(map, &["enabled"]) {
        out.enabled = v.as_bool();
    }
}

fn parse_agent_entry(name: &str, entry: &Value) -> Option<ProjectAgentConfig> {
    let name = valid_agent_name(name)?;
    let obj = entry.as_object()?;
    let prompt = string_field(
        obj,
        &[
            "prompt",
            "instructions",
            "systemPrompt",
            "system_prompt",
            "description",
        ],
    )
    .unwrap_or_default();
    let model = string_field(obj, &["model"]);
    let temperature = get_any(obj, &["temperature", "temp"])
        .and_then(Value::as_f64)
        .filter(|t| t.is_finite())
        .map(|t| t.clamp(0.0, 2.0));
    let allowed_tools = list_field(obj, &["allowedTools", "allowed_tools", "tools"]);
    let disallowed_tools = list_field(
        obj,
        &[
            "disallowedTools",
            "disallowed_tools",
            "denyTools",
            "deniedTools",
        ],
    );
    let permission_mode = string_field(obj, &["permissionMode", "permission_mode", "permission"])
        .map(|s| s.trim().to_ascii_lowercase().replace('-', "_"))
        .filter(|s| !s.is_empty());
    if prompt.is_empty()
        && model.is_none()
        && allowed_tools.is_empty()
        && disallowed_tools.is_empty()
        && permission_mode.is_none()
        && temperature.is_none()
    {
        return None;
    }
    Some(ProjectAgentConfig {
        name,
        prompt,
        model,
        temperature,
        allowed_tools,
        disallowed_tools,
        permission_mode,
    })
}

fn parse_agents(val: &Value, out: &mut BTreeMap<String, ProjectAgentConfig>) {
    match val {
        Value::Object(map) => {
            for (name, entry) in map {
                if out.len() >= MAX_PROJECT_AGENTS {
                    break;
                }
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let effective_name = string_field(obj, &["name"]).unwrap_or_else(|| name.clone());
                if let Some(agent) = parse_agent_entry(&effective_name, entry) {
                    out.insert(agent.name.to_ascii_lowercase(), agent);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                if out.len() >= MAX_PROJECT_AGENTS {
                    break;
                }
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let Some(name) = string_field(obj, &["name"]) else {
                    continue;
                };
                if let Some(agent) = parse_agent_entry(&name, item) {
                    out.insert(agent.name.to_ascii_lowercase(), agent);
                }
            }
        }
        _ => {}
    }
}

fn parse_permission_rules(val: &Value, out: &mut ProjectPermissionConfig) {
    let Some(obj) = val.as_object() else {
        return;
    };
    let source = if get_any(obj, &["allow", "ask", "deny"]).is_some() {
        obj
    } else if let Some(inner) = obj.get("rules").and_then(Value::as_object) {
        inner
    } else {
        return;
    };
    for (field, dst) in [
        ("allow", &mut out.allow),
        ("ask", &mut out.ask),
        ("deny", &mut out.deny),
    ] {
        let Some(arr) = source.get(field).and_then(Value::as_array) else {
            continue;
        };
        for rule in arr.iter().filter_map(Value::as_str) {
            let clean = rule.trim();
            if !clean.is_empty()
                && !dst.iter().any(|existing| existing == clean)
                && dst.len() < MAX_PROJECT_PERMISSION_RULES
            {
                dst.push(clean.to_string());
            }
        }
    }
}

/// Parses provider/agent/permission blocks from a JSON project config value.
/// Unknown keys and `mcp`/`settings` sections are intentionally ignored.
pub fn parse_project_config_value(value: &Value) -> ProjectConfig {
    let mut cfg = ProjectConfig::default();
    let Some(obj) = value.as_object() else {
        return cfg;
    };
    if let Some(v) = get_any(obj, &["provider", "providers"]) {
        parse_providers(v, &mut cfg.providers);
    }
    if let Some(v) = get_any(obj, &["agent", "agents"]) {
        parse_agents(v, &mut cfg.agents);
    }
    if let Some(v) = get_any(obj, &["permission", "permissions"]) {
        parse_permission_rules(v, &mut cfg.permission);
    }
    if let Some(v) = get_any(obj, &["lsp", "languageServers", "language_servers"]) {
        parse_lsp(v, &mut cfg.lsp);
    }
    cfg
}

fn read_project_config_file(path: &Path, confined_root: Option<&Path>) -> Option<ProjectConfig> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_PROJECT_CONFIG_BYTES {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    if let Some(root) = confined_root {
        let canon_root = fs::canonicalize(root).ok()?;
        if !canon.starts_with(&canon_root) {
            return None;
        }
    }
    let raw = fs::read_to_string(&canon).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    Some(parse_project_config_value(&value))
}

fn merge_file_layer(merged: &mut ProjectConfig, path: &Path, confined_root: Option<&Path>) {
    if let Some(layer) = read_project_config_file(path, confined_root) {
        merged.merge_from(&layer);
    }
}

/// Loads user + workspace project config layers with deterministic precedence.
/// `global_config_path` is the existing `~/.kova/config.json` (read-only here).
pub fn load_project_config_for_repo(
    repo_root: Option<&Path>,
    global_config_path: Option<&Path>,
    home: Option<&Path>,
) -> ProjectConfig {
    let mut merged = ProjectConfig::default();

    // User-level layers first.
    if let Some(path) = global_config_path {
        merge_file_layer(&mut merged, path, None);
    }
    if let Some(home) = home {
        let canonical_global = global_config_path.and_then(|p| fs::canonicalize(p).ok());
        for path in [
            home.join(".kova").join("config.json"),
            home.join(".kova").join("project.json"),
            home.join(".claude").join("settings.json"),
            home.join(".config").join("opencode").join("opencode.json"),
            home.join(".claude.json"),
        ] {
            if canonical_global
                .as_ref()
                .zip(fs::canonicalize(&path).ok())
                .is_some_and(|(a, b)| *a == b)
            {
                continue;
            }
            merge_file_layer(&mut merged, &path, None);
        }
    }

    // Workspace-level layers (confined to the repo root).
    if let Some(root) = repo_root.filter(|p| !p.as_os_str().is_empty()) {
        for rel in [
            ".kova/config.json",
            ".kova/project.json",
            ".kova/settings.json",
            ".kova/settings.local.json",
            ".claude/settings.json",
            ".claude/settings.local.json",
            "opencode.json",
            ".mcp.json",
        ] {
            merge_file_layer(&mut merged, &root.join(rel), Some(root));
        }
    }
    merged
}

/// Convenience loader using KOVA's default global config path and user home.
pub fn load_effective_project_config(repo_root: Option<&Path>) -> ProjectConfig {
    let global = crate::config::config_path().ok();
    let home = dirs::home_dir();
    load_project_config_for_repo(repo_root, global.as_deref(), home.as_deref())
}

/// Merges parsed project config into typed KOVA settings without overwriting
/// explicit KOVA values. Project config is ephemeral/in-memory only.
pub fn merge_into_app_settings(settings: &mut crate::config::AppSettings, project: &ProjectConfig) {
    for p in project.providers.values() {
        let Some(base_url) = p
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .and_then(|u| crate::providers::validate_base_url(u).ok())
        else {
            continue;
        };
        if let Some(existing) = settings
            .custom_providers
            .iter_mut()
            .find(|c| c.id.eq_ignore_ascii_case(&p.id))
        {
            if existing.base_url.trim().is_empty() {
                existing.base_url = base_url;
            }
            if existing.label.trim().is_empty() {
                existing.label = p.label.clone();
            }
            if existing.protocol.is_none() {
                existing.protocol = p.protocol.clone();
            }
            if existing.vault_key_ref.is_none() {
                existing.vault_key_ref = p.vault_key_ref.clone();
            }
            if existing.default_model.is_none() {
                existing.default_model = p.default_model.clone();
            }
            for (alias, target) in &p.models {
                if !existing.models.iter().any(|m| m == target) {
                    existing.models.push(target.clone());
                }
                existing
                    .model_map
                    .entry(alias.clone())
                    .or_insert_with(|| target.clone());
            }
            for (k, v) in &p.headers {
                existing
                    .headers
                    .entry(k.clone())
                    .or_insert_with(|| v.clone());
            }
            for (k, v) in &p.env {
                existing.env.entry(k.clone()).or_insert_with(|| v.clone());
            }
            continue;
        }
        if settings.custom_providers.len() >= 32 {
            break;
        }
        let mut models: Vec<String> = Vec::new();
        for target in p.models.values() {
            if !models.iter().any(|m| m == target) && models.len() < 64 {
                models.push(target.clone());
            }
        }
        if let Some(def) = &p.default_model {
            if !models.iter().any(|m| m == def) {
                models.insert(0, def.clone());
            }
        }
        settings.custom_providers.push(CustomProviderConfig {
            id: p.id.clone(),
            label: if p.label.trim().is_empty() {
                p.id.clone()
            } else {
                p.label.clone()
            },
            base_url,
            protocol: p.protocol.clone(),
            vault_key_ref: p.vault_key_ref.clone(),
            default_model: p.default_model.clone(),
            models,
            headers: p.headers.clone(),
            env: p.env.clone(),
            model_map: p.models.clone(),
        });
    }
    for (key, agent) in &project.agents {
        settings.agents.insert(key.clone(), agent.clone());
    }
}

/// Resolves an `env:VAR` reference or templated value for runtime request headers.
pub fn resolve_env_ref(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(var) = trimmed.strip_prefix("env:") {
        let val = std::env::var(var.trim()).ok()?;
        let val = val.trim().to_string();
        return (!val.is_empty()).then_some(val);
    }
    if trimmed.contains('$') {
        return expand_env_template(trimmed);
    }
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn find_provider<'a>(
    project: &'a ProjectConfig,
    provider: &str,
) -> Option<&'a ProjectProviderConfig> {
    let key = provider.trim().to_ascii_lowercase();
    if let Some(exact) = project.providers.get(&key) {
        return Some(exact);
    }
    let prefix = format!("{key}-");
    project
        .providers
        .iter()
        .find(|(id, _)| id.starts_with(&prefix))
        .map(|(_, cfg)| cfg)
}

pub fn project_provider(repo_root: Option<&Path>, provider: &str) -> Option<ProjectProviderConfig> {
    let project = load_effective_project_config(repo_root);
    find_provider(&project, provider).cloned()
}

/// Resolves a configured model alias (e.g. `fast` -> `gpt-4.1-mini`) for a
/// project provider, returning the original model when no alias is defined.
pub fn resolve_model_alias(repo_root: Option<&Path>, provider: &str, model: &str) -> String {
    let project = load_effective_project_config(repo_root);
    if let Some(cfg) = find_provider(&project, provider) {
        if let Some(mapped) = cfg.models.get(model.trim()) {
            return mapped.clone();
        }
    }
    model.to_string()
}

/// Returns custom HTTP headers for a project provider with env references
/// resolved at request time. Empty/missing env vars are skipped safely.
pub fn resolved_provider_headers(
    repo_root: Option<&Path>,
    provider: &str,
) -> Vec<(String, String)> {
    let project = load_effective_project_config(repo_root);
    let Some(cfg) = find_provider(&project, provider) else {
        return Vec::new();
    };
    let mut headers = Vec::new();
    for (name, raw_value) in &cfg.headers {
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || lower.contains(['\r', '\n', ':'])
            || matches!(
                lower.as_str(),
                "host" | "content-length" | "transfer-encoding"
            )
        {
            continue;
        }
        if let Some(value) = resolve_env_ref(raw_value) {
            if !value.contains(['\r', '\n']) {
                headers.push((name.trim().to_string(), value));
            }
        }
    }
    headers
}

/// Returns resolved provider env refs for diagnostics/tests.
pub fn resolved_provider_env(repo_root: Option<&Path>, provider: &str) -> BTreeMap<String, String> {
    let project = load_effective_project_config(repo_root);
    let mut out = BTreeMap::new();
    if let Some(cfg) = find_provider(&project, provider) {
        for (k, raw) in &cfg.env {
            if let Some(v) = resolve_env_ref(raw) {
                out.insert(k.clone(), v);
            }
        }
    }
    out
}

/// Tauri command exposing the effective parsed project config (no raw secrets;
/// env refs remain references).
#[tauri::command]
pub fn project_config_get(repo_root: Option<String>) -> ProjectConfig {
    let root = repo_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    load_effective_project_config(root)
}

#[tauri::command]
pub fn project_config_overview(repo_root: Option<String>) -> Value {
    let cfg = project_config_get(repo_root);
    json!({
        "providers": cfg.providers.keys().collect::<Vec<_>>(),
        "agents": cfg.agents.keys().collect::<Vec<_>>(),
        "allow": cfg.permission.allow.len(),
        "ask": cfg.permission.ask.len(),
        "deny": cfg.permission.deny.len(),
        "rules": {
            "allow": cfg.permission.allow.iter().map(|s| crate::secrets::scrub_credential_patterns(&crate::secrets::scrub_file_vault_secrets(s))).collect::<Vec<_>>(),
            "ask": cfg.permission.ask.iter().map(|s| crate::secrets::scrub_credential_patterns(&crate::secrets::scrub_file_vault_secrets(s))).collect::<Vec<_>>(),
            "deny": cfg.permission.deny.iter().map(|s| crate::secrets::scrub_credential_patterns(&crate::secrets::scrub_file_vault_secrets(s))).collect::<Vec<_>>()
        }
    })
}

/// Serializable summary used by diagnostics and tests.
pub fn project_config_summary(repo_root: Option<&Path>) -> Value {
    let cfg = load_effective_project_config(repo_root);
    json!({
        "providers": cfg.providers.keys().collect::<Vec<_>>(),
        "agents": cfg.agents.keys().collect::<Vec<_>>(),
        "permission": cfg.permission,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "kova-project-config-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_provider_agent_and_permission_blocks() {
        let value = json!({
            "provider": {
                "acme": {
                    "baseUrl": "https://llm.acme.test/v1",
                    "protocol": "openai",
                    "models": {
                        "fast": "acme-small",
                        "smart": "acme-large"
                    },
                    "headers": {
                        "X-Team": "core",
                        "Authorization": "Bearer ${ACME_TOKEN}"
                    },
                    "env": { "ACME_REGION": "$ACME_REGION" },
                    "vaultKeyRef": "acme_key"
                }
            },
            "agent": {
                "reviewer": {
                    "prompt": "Review carefully.",
                    "model": "smart",
                    "temperature": 0.2,
                    "allowedTools": ["read_file", "search_text"]
                }
            },
            "permission": {
                "allow": ["Read(src/*)"],
                "ask": ["Bash(git push *)"],
                "deny": ["Read(.env*)"]
            }
        });
        let cfg = parse_project_config_value(&value);
        let p = cfg.providers.get("acme").expect("provider");
        assert_eq!(p.base_url.as_deref(), Some("https://llm.acme.test/v1"));
        assert_eq!(p.models.get("fast").map(String::as_str), Some("acme-small"));
        assert_eq!(
            p.headers.get("Authorization").map(String::as_str),
            Some("Bearer ${ACME_TOKEN}")
        );
        assert_eq!(p.headers.get("X-Team").map(String::as_str), Some("core"));
        assert_eq!(
            p.env.get("ACME_REGION").map(String::as_str),
            Some("$ACME_REGION")
        );
        let a = cfg.agents.get("reviewer").expect("agent");
        assert_eq!(a.prompt, "Review carefully.");
        assert_eq!(a.model.as_deref(), Some("smart"));
        assert_eq!(a.temperature, Some(0.2));
        assert_eq!(a.allowed_tools, vec!["read_file", "search_text"]);
        assert_eq!(cfg.permission.allow, vec!["Read(src/*)"]);
        assert_eq!(cfg.permission.ask, vec!["Bash(git push *)"]);
        assert_eq!(cfg.permission.deny, vec!["Read(.env*)"]);
    }

    #[test]
    fn parses_compatible_models_list_and_tools_string_and_rejects_raw_secrets() {
        let value = json!({
            "providers": {
                "local": {
                    "base_url": "http://127.0.0.1:11434/v1",
                    "models": ["llama3", {"alias": "coder", "model": "qwen-coder"}],
                    "headers": { "Authorization": "Bearer sk-live-rawsecret" }
                }
            },
            "agents": {
                "planner": {
                    "instructions": "Plan first.",
                    "tools": "read_file, glob_files"
                }
            }
        });
        let cfg = parse_project_config_value(&value);
        let p = cfg.providers.get("local").unwrap();
        assert_eq!(p.models.get("llama3").map(String::as_str), Some("llama3"));
        assert_eq!(
            p.models.get("coder").map(String::as_str),
            Some("qwen-coder")
        );
        assert!(!p.headers.contains_key("Authorization"));
        let a = cfg.agents.get("planner").unwrap();
        assert_eq!(a.allowed_tools, vec!["read_file", "glob_files"]);
    }

    #[test]
    fn workspace_overrides_user_and_merges_without_mutating_kova_config() {
        let root = temp_dir("merge");
        let home = temp_dir("home");
        let global = home.join(".kova").join("config.json");
        fs::create_dir_all(global.parent().unwrap()).unwrap();
        let original_global = json!({
            "settings": { "theme": "dark" },
            "provider": {
                "acme": {
                    "baseUrl": "https://user.acme.test/v1",
                    "models": { "fast": "small-user" }
                }
            },
            "agent": {
                "shared": { "prompt": "user prompt", "model": "fast" }
            }
        });
        fs::write(
            &global,
            serde_json::to_string_pretty(&original_global).unwrap(),
        )
        .unwrap();
        fs::create_dir_all(root.join(".kova")).unwrap();
        fs::write(
            root.join(".kova/project.json"),
            serde_json::to_string(&json!({
                "provider": {
                    "acme": {
                        "baseUrl": "https://workspace.acme.test/v1",
                        "models": { "smart": "large-workspace" },
                        "vaultKeyRef": "acme_workspace"
                    },
                    "ollama": {
                        "baseUrl": "http://127.0.0.1:11434/v1",
                        "models": ["llama3"]
                    }
                },
                "agent": {
                    "reviewer": { "prompt": "Workspace reviewer", "allowedTools": ["read_file"] }
                },
                "permission": { "deny": ["Read(.env*)"] }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            root.join(".kova/settings.json"),
            serde_json::to_string(&json!({
                "defaultPermissionMode": "ask",
                "permissions": { "deny": ["Read(.env.local)"] }
            }))
            .unwrap(),
        )
        .unwrap();

        let merged = load_project_config_for_repo(Some(&root), Some(&global), Some(&home));
        let acme = merged.providers.get("acme").unwrap();
        assert_eq!(
            acme.base_url.as_deref(),
            Some("https://workspace.acme.test/v1")
        );
        assert_eq!(
            acme.models.get("fast").map(String::as_str),
            Some("small-user")
        );
        assert_eq!(
            acme.models.get("smart").map(String::as_str),
            Some("large-workspace")
        );
        assert_eq!(acme.vault_key_ref.as_deref(), Some("acme_workspace"));
        assert!(merged.providers.contains_key("ollama"));
        assert_eq!(merged.agents.get("shared").unwrap().prompt, "user prompt");
        assert_eq!(
            merged.agents.get("reviewer").unwrap().prompt,
            "Workspace reviewer"
        );
        assert_eq!(
            merged.permission.deny,
            vec!["Read(.env*)", "Read(.env.local)"]
        );

        let mut settings = crate::config::AppSettings::default();
        merge_into_app_settings(&mut settings, &merged);
        assert_eq!(settings.custom_providers.len(), 2);
        assert_eq!(settings.agents.len(), 2);
        let acme_setting = settings
            .custom_providers
            .iter()
            .find(|p| p.id == "acme")
            .unwrap();
        assert_eq!(acme_setting.base_url, "https://workspace.acme.test/v1");
        assert_eq!(
            acme_setting.model_map.get("smart").map(String::as_str),
            Some("large-workspace")
        );

        // Existing ~/.kova/config.json was only read, never rewritten.
        let after: Value = serde_json::from_str(&fs::read_to_string(&global).unwrap()).unwrap();
        assert_eq!(after, original_global);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn existing_kova_custom_provider_is_preserved_when_merging_project_layer() {
        let project = parse_project_config_value(&json!({
            "provider": {
                "acme": {
                    "baseUrl": "https://project.acme.test/v1",
                    "models": { "fast": "project-small" },
                    "headers": { "X-Project": "1" }
                }
            }
        }));
        let mut settings = crate::config::AppSettings::default();
        settings.custom_providers.push(CustomProviderConfig {
            id: "acme".into(),
            label: "Existing".into(),
            base_url: "https://existing.acme.test/v1".into(),
            protocol: None,
            vault_key_ref: Some("existing_key".into()),
            default_model: Some("existing-model".into()),
            models: vec!["existing-model".into()],
            headers: BTreeMap::new(),
            env: BTreeMap::new(),
            model_map: BTreeMap::new(),
        });
        merge_into_app_settings(&mut settings, &project);
        assert_eq!(settings.custom_providers.len(), 1);
        let p = &settings.custom_providers[0];
        assert_eq!(p.base_url, "https://existing.acme.test/v1");
        assert_eq!(p.default_model.as_deref(), Some("existing-model"));
        assert_eq!(p.headers.get("X-Project").map(String::as_str), Some("1"));
        assert!(p.model_map.contains_key("fast"));
    }
    #[test]
    fn env_refs_resolve_templates_without_exposing_raw_secrets() {
        std::env::set_var("KOVA_TEST_TEMPLATE_TOKEN", "runtime-value");
        assert_eq!(
            normalize_env_ref("Bearer ${KOVA_TEST_TEMPLATE_TOKEN}").as_deref(),
            Some("Bearer ${KOVA_TEST_TEMPLATE_TOKEN}")
        );
        assert_eq!(
            resolve_env_ref("Bearer ${KOVA_TEST_TEMPLATE_TOKEN}").as_deref(),
            Some("Bearer runtime-value")
        );
        assert_eq!(
            normalize_env_ref("Bearer sk-live-rawsecret").as_deref(),
            None
        );
        std::env::remove_var("KOVA_TEST_TEMPLATE_TOKEN");
    }
}
