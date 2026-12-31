//! Live messaging gateway bridge (Issue #447).
//!
//! Supports Telegram, Discord, Slack, and WhatsApp bot/webhook payloads. Gateway
//! configuration lives in the Secret Vault (`gateway_config_<platform>`) and
//! bot credentials are referenced by vault key (`vaultKeyRef`), never inlined.
//! Every sender must be explicitly present in the configured allowlist;
//! empty allowlists, wildcards, unknown platforms, and disabled gateways deny
//! by default.
//!
//! Accepted messages are routed into `jobs.db` and the shared `agent_engine`
//! using a stable per-(platform, chat, thread) session mapping stored in
//! `jobs.db`, so replies continue the same conversation thread.

use crate::agent_engine::{
    answer_engine_run_inner, approve_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, AgentEngineState, ApprovalDecision, EngineRunStatus, PermissionMode,
};
use crate::agent_store::{create_session, get_session, AgentStoreState};
use crate::job_queue::{
    claim_in_conn, complete_in_conn, enqueue_in_conn, fail_in_conn, valid_ws_id,
    JobQueueState,
};
use crate::secrets::{write_secret_internal, SecretMeta, SecretVaultLock};
use crate::util::now_epoch_ms_i64;
use reqwest::blocking::Client;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_BODY_CHARS: usize = 16_000;
const MAX_ALLOWED_SENDERS: usize = 128;
const MAX_SENDER_LEN: usize = 128;
const MAX_REPLY_CHARS: usize = 12_000;
const POLL_INTERVAL: Duration = Duration::from_millis(100);

pub const GATEWAY_PLATFORMS: &[&str] = &["telegram", "discord", "slack", "whatsapp"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct GatewayConfig {
    pub platform: String,
    pub enabled: bool,
    /// Secret Vault key holding the bot token / API credential.
    pub vault_key_ref: String,
    /// Optional Secret Vault key holding the webhook signing/verification secret.
    pub webhook_secret_ref: Option<String>,
    /// Explicit sender IDs allowed to talk to the agent (deny-by-default).
    pub allowed_senders: Vec<String>,
    pub workspace_id: String,
    pub repo_cwd: String,
    pub provider: String,
    pub model: String,
    pub permission_mode: String,
    /// Platform-specific account id (WhatsApp phone_number_id, etc.).
    pub account_id: Option<String>,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            platform: String::new(),
            enabled: false,
            vault_key_ref: String::new(),
            webhook_secret_ref: None,
            allowed_senders: Vec::new(),
            workspace_id: String::new(),
            repo_cwd: String::new(),
            provider: "openai-api".into(),
            model: String::new(),
            permission_mode: "ask".into(),
            account_id: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayCredential {
    pub token: String,
    pub signing_secret: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InboundMessage {
    pub platform: String,
    pub sender_id: String,
    pub chat_id: String,
    pub thread_id: Option<String>,
    pub message_id: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutboundMessage {
    pub chat_id: String,
    pub thread_id: Option<String>,
    pub reply_to: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct GatewayRoute {
    pub job_id: i64,
    pub session_id: String,
    pub thread_key: String,
    pub inbound: InboundMessage,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayIngestSummary {
    pub platform: String,
    pub accepted: usize,
    pub rejected: usize,
    pub jobs: Vec<i64>,
}

pub fn config_secret_name(platform: &str) -> String {
    format!("gateway_config_{}", platform.trim().to_ascii_lowercase())
}

pub fn default_credential_secret(platform: &str) -> String {
    format!("gateway_{}_token", platform.trim().to_ascii_lowercase())
}

fn validate_secret_ref(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 160
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

pub fn validate_config(config: &GatewayConfig) -> Result<(), String> {
    let platform = config.platform.trim().to_ascii_lowercase();
    if !GATEWAY_PLATFORMS.contains(&platform.as_str()) {
        return Err(format!(
            "unsupported gateway platform '{}' (expected telegram, discord, slack, or whatsapp)",
            config.platform
        ));
    }
    if !valid_ws_id(config.workspace_id.trim()) {
        return Err("gateway workspaceId must be 1..=64 alphanumeric/_- characters".into());
    }
    if config.vault_key_ref.trim().is_empty() || !validate_secret_ref(config.vault_key_ref.trim()) {
        return Err("gateway vaultKeyRef must be a valid Secret Vault key name".into());
    }
    if let Some(secret_ref) = config.webhook_secret_ref.as_deref() {
        if !secret_ref.trim().is_empty() && !validate_secret_ref(secret_ref.trim()) {
            return Err("gateway webhookSecretRef must be a valid Secret Vault key name".into());
        }
    }
    if config.allowed_senders.len() > MAX_ALLOWED_SENDERS {
        return Err(format!("gateway allowlist exceeds {MAX_ALLOWED_SENDERS} senders"));
    }
    for sender in &config.allowed_senders {
        let trimmed = sender.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_SENDER_LEN || trimmed.contains('*') {
            return Err("gateway allowedSenders must be explicit sender IDs (wildcards are not allowed)".into());
        }
    }
    Ok(())
}

/// Deny-by-default sender authorization. Empty allowlists, empty sender IDs,
/// and wildcard entries never authorize.
pub fn is_sender_allowed(config: &GatewayConfig, sender_id: &str) -> bool {
    if !config.enabled {
        return false;
    }
    let sender = sender_id.trim();
    if sender.is_empty() {
        return false;
    }
    config.allowed_senders.iter().any(|allowed| {
        let a = allowed.trim();
        !a.is_empty() && !a.contains('*') && a == sender
    })
}

pub fn authorize_sender(config: &GatewayConfig, sender_id: &str) -> Result<(), String> {
    validate_config(config)?;
    if !is_sender_allowed(config, sender_id) {
        return Err("sender is not in the gateway allowlist".into());
    }
    Ok(())
}

fn sanitize_text(raw: &str) -> String {
    let scrubbed = crate::secrets::scrub_file_vault_secrets(raw);
    let flattened: String = scrubbed
        .chars()
        .filter(|c| *c != '\0' && (!c.is_control() || matches!(c, '\n' | '\r' | '\t')))
        .collect();
    flattened.trim().chars().take(MAX_BODY_CHARS).collect()
}

fn header_lookup<'a>(headers: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn hmac_sha256_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        let mut h = Sha256::new();
        h.update(key);
        let digest = h.finalize();
        k[..32].copy_from_slice(&digest);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    outer
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let max = ab.len().max(bb.len());
    let mut diff = if ab.len() == bb.len() { 0u8 } else { 1u8 };
    for i in 0..max {
        diff |= ab.get(i).copied().unwrap_or(0) ^ bb.get(i).copied().unwrap_or(0);
    }
    diff == 0
}

fn verify_hmac_header(
    headers: &HashMap<String, String>,
    body: &str,
    secret: Option<&str>,
    header_name: &str,
    prefix: &str,
) -> Result<(), String> {
    let Some(secret) = secret.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let provided = header_lookup(headers, header_name)
        .ok_or_else(|| format!("missing {header_name} signature header"))?;
    let provided = provided.strip_prefix(prefix).unwrap_or(provided);
    let expected = hmac_sha256_hex(secret.as_bytes(), body.as_bytes());
    if !constant_time_eq(provided.trim(), &expected) {
        return Err("gateway webhook signature verification failed".into());
    }
    Ok(())
}

const SLACK_REPLAY_WINDOW_SECS: i64 = 300;

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Slack v0 request signature: HMAC-SHA256(secret, `v0:{timestamp}:{body}`) with
/// a strict 5-minute replay window (Issue #454).
fn verify_slack_signature(
    headers: &HashMap<String, String>,
    body: &str,
    secret: Option<&str>,
    now_secs: i64,
) -> Result<(), String> {
    let secret = secret
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "slack signing secret is not configured".to_string())?;
    let ts = header_lookup(headers, "x-slack-request-timestamp")
        .ok_or_else(|| "missing X-Slack-Request-Timestamp header".to_string())?;
    let ts_num: i64 = ts
        .trim()
        .parse()
        .map_err(|_| "invalid X-Slack-Request-Timestamp header".to_string())?;
    if (now_secs - ts_num).abs() > SLACK_REPLAY_WINDOW_SECS {
        return Err("slack webhook timestamp is outside the 5-minute replay window".into());
    }
    let provided = header_lookup(headers, "x-slack-signature")
        .ok_or_else(|| "missing X-Slack-Signature header".to_string())?;
    let provided = provided.strip_prefix("v0=").unwrap_or(provided);
    let base = format!("v0:{ts}:{body}");
    let expected = hmac_sha256_hex(secret.as_bytes(), base.as_bytes());
    if !constant_time_eq(provided.trim(), &expected) {
        return Err("slack webhook signature verification failed".into());
    }
    Ok(())
}

fn hex_decode(input: &str) -> Option<Vec<u8>> {
    let s = input.trim();
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

/// Discord interaction signature: Ed25519(`timestamp + body`, `X-Signature-Ed25519`)
/// using the configured application public key (Issue #454).
fn verify_discord_signature(
    headers: &HashMap<String, String>,
    body: &str,
    public_key_hex: Option<&str>,
) -> Result<(), String> {
    let key_hex = public_key_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "discord public key is not configured".to_string())?;
    let key = hex_decode(key_hex)
        .filter(|k| k.len() == 32)
        .ok_or_else(|| "discord public key must be 32-byte hex".to_string())?;
    let sig_hex = header_lookup(headers, "x-signature-ed25519")
        .ok_or_else(|| "missing X-Signature-Ed25519 header".to_string())?;
    let ts = header_lookup(headers, "x-signature-timestamp")
        .ok_or_else(|| "missing X-Signature-Timestamp header".to_string())?;
    let sig = hex_decode(sig_hex)
        .filter(|s| s.len() == 64)
        .ok_or_else(|| "invalid X-Signature-Ed25519 header".to_string())?;
    let mut message = Vec::with_capacity(ts.len() + body.len());
    message.extend_from_slice(ts.as_bytes());
    message.extend_from_slice(body.as_bytes());
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &key)
        .verify(&message, &sig)
        .map_err(|_| "discord interaction signature verification failed".to_string())
}

fn discord_is_ping_body(body: &str) -> bool {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("type").and_then(Value::as_u64))
        == Some(1)
}

pub trait GatewayAdapter: Send + Sync {
    fn platform(&self) -> &'static str;
    fn parse_inbound(
        &self,
        headers: &HashMap<String, String>,
        body: &str,
        config: &GatewayConfig,
        credential: &GatewayCredential,
    ) -> Result<Vec<InboundMessage>, String>;
    fn send_reply(
        &self,
        config: &GatewayConfig,
        credential: &GatewayCredential,
        outbound: &OutboundMessage,
    ) -> Result<(), String>;
}

pub fn adapter_for(platform: &str) -> Result<Arc<dyn GatewayAdapter>, String> {
    match platform.trim().to_ascii_lowercase().as_str() {
        "telegram" => Ok(Arc::new(TelegramAdapter)),
        "discord" => Ok(Arc::new(DiscordAdapter)),
        "slack" => Ok(Arc::new(SlackAdapter)),
        "whatsapp" => Ok(Arc::new(WhatsAppAdapter)),
        other => Err(format!("unsupported gateway platform '{other}'")),
    }
}

pub struct TelegramAdapter;
pub struct DiscordAdapter;
pub struct SlackAdapter;
pub struct WhatsAppAdapter;

impl GatewayAdapter for TelegramAdapter {
    fn platform(&self) -> &'static str {
        "telegram"
    }

    fn parse_inbound(
        &self,
        headers: &HashMap<String, String>,
        body: &str,
        config: &GatewayConfig,
        credential: &GatewayCredential,
    ) -> Result<Vec<InboundMessage>, String> {
        // Telegram's optional secret-token header is a direct constant-time compare.
        if let Some(secret) = credential.signing_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let provided = header_lookup(headers, "x-telegram-bot-api-secret-token")
                .ok_or_else(|| "missing X-Telegram-Bot-Api-Secret-Token header".to_string())?;
            if !constant_time_eq(provided.trim(), secret) {
                return Err("telegram webhook secret mismatch".into());
            }
        }
        let _ = config;
        let value: Value = serde_json::from_str(body).map_err(|e| format!("invalid telegram JSON: {e}"))?;
        let updates: Vec<&Value> = if let Some(arr) = value.get("result").and_then(Value::as_array) {
            arr.iter().collect()
        } else {
            vec![&value]
        };
        let mut out = Vec::new();
        for update in updates {
            let Some(msg) = update.get("message") else { continue };
            let Some(chat_id) = msg.pointer("/chat/id").map(value_id_string) else { continue };
            let Some(sender_id) = msg.pointer("/from/id").map(value_id_string) else { continue };
            let text = msg
                .get("text")
                .and_then(Value::as_str)
                .or_else(|| msg.get("caption").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            if text.is_empty() {
                continue;
            }
            let thread_id = msg.get("message_thread_id").map(value_id_string);
            let message_id = msg.get("message_id").map(value_id_string).unwrap_or_default();
            out.push(InboundMessage {
                platform: "telegram".into(),
                sender_id,
                chat_id,
                thread_id,
                message_id,
                text,
            });
        }
        Ok(out)
    }

    fn send_reply(
        &self,
        config: &GatewayConfig,
        credential: &GatewayCredential,
        outbound: &OutboundMessage,
    ) -> Result<(), String> {
        let _ = config;
        if credential.token.trim().is_empty() {
            return Err("telegram bot token is missing from Secret Vault".into());
        }
        let url = format!("https://api.telegram.org/bot{}/sendMessage", credential.token.trim());
        let mut payload = json!({
            "chat_id": outbound.chat_id,
            "text": outbound.text.chars().take(4096).collect::<String>(),
        });
        if let Some(thread) = outbound.thread_id.as_deref().and_then(|s| s.parse::<i64>().ok()) {
            payload["message_thread_id"] = json!(thread);
        }
        if let Some(reply) = outbound.reply_to.as_deref().and_then(|s| s.parse::<i64>().ok()) {
            payload["reply_to_message_id"] = json!(reply);
        }
        post_json(&url, None, &payload)
    }
}

impl GatewayAdapter for DiscordAdapter {
    fn platform(&self) -> &'static str {
        "discord"
    }

    fn parse_inbound(
        &self,
        headers: &HashMap<String, String>,
        body: &str,
        _config: &GatewayConfig,
        credential: &GatewayCredential,
    ) -> Result<Vec<InboundMessage>, String> {
        let value: Value = serde_json::from_str(body).map_err(|e| format!("invalid discord JSON: {e}"))?;
        let has_public_key = credential
            .signing_secret
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        if has_public_key || header_lookup(headers, "x-signature-ed25519").is_some() {
            verify_discord_signature(headers, body, credential.signing_secret.as_deref())?;
        }
        if value.get("type").and_then(Value::as_u64) == Some(1) {
            // Interaction PING is answered by the HTTP dispatcher with PONG.
            return Ok(Vec::new());
        }
        // Discord gateway relays often forward message objects; accept a single
        // message object or `{ messages: [...] }`.
        let items: Vec<&Value> = if let Some(arr) = value.get("messages").and_then(Value::as_array) {
            arr.iter().collect()
        } else {
            vec![&value]
        };
        let mut out = Vec::new();
        for item in items {
            if item.pointer("/author/bot").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let Some(chat_id) = item.get("channel_id").and_then(Value::as_str) else { continue };
            let Some(sender_id) = item.pointer("/author/id").and_then(Value::as_str) else { continue };
            let Some(content) = item.get("content").and_then(Value::as_str) else { continue };
            let text = content.trim();
            if text.is_empty() {
                continue;
            }
            out.push(InboundMessage {
                platform: "discord".into(),
                sender_id: sender_id.to_string(),
                chat_id: chat_id.to_string(),
                thread_id: item.get("thread_id").and_then(Value::as_str).map(ToString::to_string),
                message_id: item.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                text: text.to_string(),
            });
        }
        Ok(out)
    }

    fn send_reply(
        &self,
        config: &GatewayConfig,
        credential: &GatewayCredential,
        outbound: &OutboundMessage,
    ) -> Result<(), String> {
        let _ = config;
        if credential.token.trim().is_empty() {
            return Err("discord bot token is missing from Secret Vault".into());
        }
        let url = format!(
            "https://discord.com/api/v10/channels/{}/messages",
            outbound.chat_id.replace(|c: char| !c.is_ascii_digit(), "")
        );
        let mut payload = json!({
            "content": outbound.text.chars().take(2000).collect::<String>(),
        });
        if let Some(reply) = outbound.reply_to.as_deref().filter(|s| !s.is_empty()) {
            payload["message_reference"] = json!({ "message_id": reply });
        }
        post_json(&url, Some(&format!("Bot {}", credential.token.trim())), &payload)
    }
}

impl GatewayAdapter for SlackAdapter {
    fn platform(&self) -> &'static str {
        "slack"
    }

    fn parse_inbound(
        &self,
        headers: &HashMap<String, String>,
        body: &str,
        _config: &GatewayConfig,
        credential: &GatewayCredential,
    ) -> Result<Vec<InboundMessage>, String> {
        verify_slack_signature(
            headers,
            body,
            credential.signing_secret.as_deref(),
            now_unix_secs(),
        )?;
        let value: Value = serde_json::from_str(body).map_err(|e| format!("invalid slack JSON: {e}"))?;
        if value.get("type").and_then(Value::as_str) == Some("url_verification") {
            return Ok(Vec::new());
        }
        let event = match value.get("event") {
            Some(e) => e,
            None => return Ok(Vec::new()),
        };
        if event.get("bot_id").is_some() || event.get("subtype").is_some() {
            return Ok(Vec::new());
        }
        if event.get("type").and_then(Value::as_str) != Some("message") {
            return Ok(Vec::new());
        }
        let Some(chat_id) = event.get("channel").and_then(Value::as_str) else { return Ok(Vec::new()) };
        let Some(sender_id) = event.get("user").and_then(Value::as_str) else { return Ok(Vec::new()) };
        let text = event.get("text").and_then(Value::as_str).unwrap_or("").trim();
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let ts = event.get("ts").and_then(Value::as_str).map(ToString::to_string);
        let thread_id = event
            .get("thread_ts")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        Ok(vec![InboundMessage {
            platform: "slack".into(),
            sender_id: sender_id.to_string(),
            chat_id: chat_id.to_string(),
            thread_id,
            message_id: ts.unwrap_or_default(),
            text: text.to_string(),
        }])
    }

    fn send_reply(
        &self,
        _config: &GatewayConfig,
        credential: &GatewayCredential,
        outbound: &OutboundMessage,
    ) -> Result<(), String> {
        if credential.token.trim().is_empty() {
            return Err("slack bot token is missing from Secret Vault".into());
        }
        let mut payload = json!({
            "channel": outbound.chat_id,
            "text": outbound.text.chars().take(4000).collect::<String>(),
        });
        if let Some(thread) = outbound.thread_id.as_deref().or(outbound.reply_to.as_deref()) {
            payload["thread_ts"] = json!(thread);
        }
        post_json(
            "https://slack.com/api/chat.postMessage",
            Some(&format!("Bearer {}", credential.token.trim())),
            &payload,
        )
    }
}

impl GatewayAdapter for WhatsAppAdapter {
    fn platform(&self) -> &'static str {
        "whatsapp"
    }

    fn parse_inbound(
        &self,
        headers: &HashMap<String, String>,
        body: &str,
        _config: &GatewayConfig,
        credential: &GatewayCredential,
    ) -> Result<Vec<InboundMessage>, String> {
        verify_hmac_header(
            headers,
            body,
            credential.signing_secret.as_deref(),
            "x-hub-signature-256",
            "sha256=",
        )?;
        let value: Value = serde_json::from_str(body).map_err(|e| format!("invalid whatsapp JSON: {e}"))?;
        let mut out = Vec::new();
        let Some(entries) = value.get("entry").and_then(Value::as_array) else { return Ok(Vec::new()) };
        for entry in entries {
            let Some(changes) = entry.get("changes").and_then(Value::as_array) else { continue };
            for change in changes {
                let Some(messages) = change.pointer("/value/messages").and_then(Value::as_array) else {
                    continue;
                };
                for msg in messages {
                    let Some(sender) = msg.get("from").and_then(Value::as_str) else { continue };
                    let text = msg
                        .pointer("/text/body")
                        .and_then(Value::as_str)
                        .or_else(|| msg.pointer("/button/text").and_then(Value::as_str))
                        .unwrap_or("")
                        .trim();
                    if text.is_empty() {
                        continue;
                    }
                    out.push(InboundMessage {
                        platform: "whatsapp".into(),
                        sender_id: sender.to_string(),
                        chat_id: sender.to_string(),
                        thread_id: None,
                        message_id: msg.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                        text: text.to_string(),
                    });
                }
            }
        }
        Ok(out)
    }

    fn send_reply(
        &self,
        config: &GatewayConfig,
        credential: &GatewayCredential,
        outbound: &OutboundMessage,
    ) -> Result<(), String> {
        let account = config
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "whatsapp accountId (phone_number_id) is not configured".to_string())?;
        if credential.token.trim().is_empty() {
            return Err("whatsapp access token is missing from Secret Vault".into());
        }
        let url = format!("https://graph.facebook.com/v20.0/{account}/messages");
        let mut payload = json!({
            "messaging_product": "whatsapp",
            "to": outbound.chat_id,
            "type": "text",
            "text": { "body": outbound.text.chars().take(4000).collect::<String>() },
        });
        if let Some(reply) = outbound.reply_to.as_deref().filter(|s| !s.is_empty()) {
            payload["context"] = json!({ "message_id": reply });
        }
        post_json(&url, Some(&format!("Bearer {}", credential.token.trim())), &payload)
    }
}

fn value_id_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn post_json(url: &str, bearer: Option<&str>, payload: &Value) -> Result<(), String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("gateway HTTP client failed: {e}"))?;
    let body = serde_json::to_string(payload).map_err(|e| format!("gateway payload encode failed: {e}"))?;
    let mut req = client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body);
    if let Some(auth) = bearer {
        req = req.header("Authorization", auth);
    }
    let resp = req.send().map_err(|e| format!("gateway send request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(format!(
            "gateway platform rejected reply ({status}): {}",
            text.chars().take(300).collect::<String>()
        ));
    }
    Ok(())
}

fn load_credential(config: &GatewayConfig) -> Result<GatewayCredential, String> {
    let token = crate::secrets::read_secret_internal(config.vault_key_ref.trim())
        .ok_or_else(|| format!("gateway credential '{}' is missing from Secret Vault", config.vault_key_ref.trim()))?;
    let signing_secret = config
        .webhook_secret_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(crate::secrets::read_secret_internal);
    Ok(GatewayCredential { token, signing_secret })
}

fn thread_key_for(inbound: &InboundMessage) -> String {
    inbound
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string()
}

fn session_exists(store: &AgentStoreState, session_id: &str) -> bool {
    store
        .0
        .lock()
        .ok()
        .and_then(|conn| get_session(&conn, session_id).ok())
        .is_some()
}

/// Authorizes an inbound message, resolves/creates its per-chat-thread
/// `agent_engine` session, enqueues and claims a job in `jobs.db`, and records
/// the thread mapping. Rejected senders create neither jobs nor sessions.
pub fn route_message(
    jobs_conn: &Connection,
    store: &AgentStoreState,
    config: &GatewayConfig,
    inbound: &InboundMessage,
) -> Result<GatewayRoute, String> {
    validate_config(config)?;
    if !config.enabled {
        return Err("gateway is disabled".into());
    }
    if !inbound.platform.trim().eq_ignore_ascii_case(config.platform.trim()) {
        return Err("inbound platform does not match gateway config".into());
    }
    authorize_sender(config, &inbound.sender_id)?;
    let clean_text = sanitize_text(&inbound.text);
    if clean_text.is_empty() {
        return Err("message text is empty".into());
    }
    if inbound.chat_id.trim().is_empty() {
        return Err("message chat_id is empty".into());
    }
    let platform = config.platform.trim().to_ascii_lowercase();
    let thread_key = thread_key_for(inbound);

    let existing: Option<String> = jobs_conn
        .query_row(
            "SELECT session_id FROM gateway_threads
             WHERE platform = ?1 AND chat_id = ?2 AND thread_key = ?3",
            params![platform, inbound.chat_id, thread_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("gateway session lookup failed: {e}"))?;

    let session_id = match existing {
        Some(sid) if session_exists(store, &sid) => sid,
        _ => {
            let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
            let title = format!(
                "{} · {}",
                platform,
                inbound.text.trim().chars().take(80).collect::<String>()
            );
            let created = create_session(
                &conn,
                config.workspace_id.trim(),
                &title,
                config.repo_cwd.trim(),
                config.provider.trim(),
                config.model.trim(),
            )?;
            created.id
        }
    };

    let title: String = format!(
        "{} message: {}",
        platform,
        clean_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(90)
            .collect::<String>()
    );
    let routed_model = if config.model.trim().is_empty() {
        None
    } else {
        Some(config.model.trim())
    };
    let job = enqueue_in_conn(
        jobs_conn,
        config.workspace_id.trim(),
        &title,
        &clean_text,
        60,
        0,
        routed_model,
        None,
    )?;
    let claimed = claim_in_conn(
        jobs_conn,
        config.workspace_id.trim(),
        &format!("gateway-{platform}"),
        Some(job.id),
    )?
    .ok_or_else(|| "gateway job could not be claimed".to_string())?;

    jobs_conn
        .execute(
            "INSERT INTO gateway_threads
                (platform, chat_id, thread_key, workspace_id, session_id, last_job_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(platform, chat_id, thread_key) DO UPDATE SET
                workspace_id = excluded.workspace_id,
                session_id = excluded.session_id,
                last_job_id = excluded.last_job_id,
                updated_at = excluded.updated_at",
            params![
                platform,
                inbound.chat_id,
                thread_key,
                config.workspace_id.trim(),
                session_id,
                claimed.id,
                now_epoch_ms_i64()
            ],
        )
        .map_err(|e| format!("gateway thread mapping save failed: {e}"))?;

    crate::events::publish(
        "gateway_message_routed",
        "agent_engine",
        json!({
            "platform": platform,
            "jobId": claimed.id,
            "sessionId": session_id,
            "chatId": inbound.chat_id,
        }),
    );

    Ok(GatewayRoute {
        job_id: claimed.id,
        session_id,
        thread_key,
        inbound: InboundMessage {
            text: clean_text,
            ..inbound.clone()
        },
    })
}

fn parse_permission_mode(raw: &str) -> PermissionMode {
    match raw.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "plan" => PermissionMode::Plan,
        "manual" => PermissionMode::Manual,
        "accept_edits" | "acceptedits" => PermissionMode::AcceptEdits,
        "bypass" => PermissionMode::Bypass,
        _ => PermissionMode::Ask,
    }
}

fn dispatch_route_in_background(
    jobs: JobQueueState,
    engine: AgentEngineState,
    store: AgentStoreState,
    config: GatewayConfig,
    route: GatewayRoute,
    adapter: Arc<dyn GatewayAdapter>,
    credential: GatewayCredential,
) {
    thread::spawn(move || {
        let workspace_id = config.workspace_id.trim().to_string();
        let provider = if config.provider.trim().is_empty() {
            "openai-api".to_string()
        } else {
            config.provider.trim().to_string()
        };
        let model = if config.model.trim().is_empty() {
            crate::providers::lookup_provider_config(&provider)
                .and_then(|p| p.model_hint)
                .unwrap_or_else(|| "gpt-5".to_string())
        } else {
            config.model.trim().to_string()
        };
        let mode = parse_permission_mode(&config.permission_mode);

        let run = start_engine_run_inner(
            &engine,
            &store,
            None,
            workspace_id.clone(),
            provider,
            model,
            config.repo_cwd.clone(),
            route.inbound.text.clone(),
            Some(route.session_id.clone()),
            None,
            None,
            Some(mode),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );

        let handle = match run {
            Ok(h) => h,
            Err(e) => {
                if let Ok(conn) = jobs.0.lock() {
                    let _ = fail_in_conn(&conn, &workspace_id, route.job_id, &e);
                }
                let _ = adapter.send_reply(
                    &config,
                    &credential,
                    &OutboundMessage {
                        chat_id: route.inbound.chat_id.clone(),
                        thread_id: route.inbound.thread_id.clone(),
                        reply_to: Some(route.inbound.message_id.clone()),
                        text: format!("KOVA could not start the run: {e}"),
                    },
                );
                return;
            }
        };

        let mut denied_call: Option<String> = None;
        let mut answered_question: Option<String> = None;
        loop {
            let snap = match poll_engine_run_inner(&engine, &handle.run_id) {
                Ok(s) => s,
                Err(e) => {
                    if let Ok(conn) = jobs.0.lock() {
                        let _ = fail_in_conn(&conn, &workspace_id, route.job_id, &e);
                    }
                    return;
                }
            };
            if snap.done {
                let ok = matches!(snap.status, EngineRunStatus::Completed | EngineRunStatus::Limited);
                let (reply, err) = if ok {
                    (snap.text.clone(), None)
                } else {
                    (
                        snap.text.clone(),
                        snap.error
                            .clone()
                            .or_else(|| Some(format!("gateway run ended with status {:?}", snap.status))),
                    )
                };
                if let Ok(conn) = jobs.0.lock() {
                    if let Some(ref e) = err {
                        let _ = fail_in_conn(&conn, &workspace_id, route.job_id, e);
                    } else {
                        let _ = complete_in_conn(&conn, &workspace_id, route.job_id);
                    }
                }
                let text = if reply.trim().is_empty() {
                    err.unwrap_or_else(|| "Run completed with no text response.".to_string())
                } else {
                    reply.chars().take(MAX_REPLY_CHARS).collect::<String>()
                };
                let _ = adapter.send_reply(
                    &config,
                    &credential,
                    &OutboundMessage {
                        chat_id: route.inbound.chat_id.clone(),
                        thread_id: route.inbound.thread_id.clone(),
                        reply_to: Some(route.inbound.message_id.clone()),
                        text,
                    },
                );
                crate::events::publish(
                    "gateway_reply_sent",
                    "agent_engine",
                    json!({
                        "platform": config.platform,
                        "jobId": route.job_id,
                        "sessionId": route.session_id,
                        "ok": err_is_none_marker(&snap.status),
                    }),
                );
                return;
            }
            if let Some(pending) = snap.pending_approval.as_ref() {
                if denied_call.as_deref() != Some(pending.call_id.as_str()) {
                    let _ = approve_engine_run_inner(
                        &engine,
                        &handle.run_id,
                        &pending.call_id,
                        ApprovalDecision::Deny,
                    );
                    denied_call = Some(pending.call_id.clone());
                }
            }
            if let Some(question) = snap.pending_question.as_ref() {
                if answered_question.as_deref() != Some(question.call_id.as_str()) {
                    let _ = answer_engine_run_inner(&engine, &handle.run_id, &question.call_id, "");
                    answered_question = Some(question.call_id.clone());
                }
            }
            thread::sleep(POLL_INTERVAL);
        }
    });
}

fn err_is_none_marker(status: &EngineRunStatus) -> bool {
    matches!(status, EngineRunStatus::Completed | EngineRunStatus::Limited)
}

/// Handles one webhook/update payload from a platform: verifies/parses it,
/// enforces the deny-by-default allowlist, routes accepted messages through
/// `jobs.db` + `agent_engine`, and streams replies back to the originating chat.
#[allow(clippy::too_many_arguments)]
pub fn ingest_payload(
    jobs: JobQueueState,
    engine: AgentEngineState,
    store: AgentStoreState,
    config: GatewayConfig,
    adapter: Arc<dyn GatewayAdapter>,
    credential: GatewayCredential,
    headers: &HashMap<String, String>,
    body: &str,
) -> Result<GatewayIngestSummary, String> {
    validate_config(&config)?;
    if !config.enabled {
        return Err("gateway is disabled".into());
    }
    let inbound_messages = adapter.parse_inbound(headers, body, &config, &credential)?;
    let mut accepted = 0usize;
    let mut rejected = 0usize;
    let mut job_ids = Vec::new();
    for inbound in inbound_messages {
        let conn = jobs.0.lock().map_err(|_| "jobs lock poisoned")?;
        match route_message(&conn, &store, &config, &inbound) {
            Ok(route) => {
                drop(conn);
                accepted += 1;
                job_ids.push(route.job_id);
                dispatch_route_in_background(
                    jobs.clone(),
                    engine.clone(),
                    store.clone(),
                    config.clone(),
                    route,
                    Arc::clone(&adapter),
                    credential.clone(),
                );
            }
            Err(e) => {
                drop(conn);
                rejected += 1;
                crate::events::publish(
                    "gateway_message_rejected",
                    "agent_engine",
                    json!({
                        "platform": config.platform,
                        "senderId": inbound.sender_id,
                        "reason": e,
                    }),
                );
            }
        }
    }
    Ok(GatewayIngestSummary {
        platform: config.platform.to_ascii_lowercase(),
        accepted,
        rejected,
        jobs: job_ids,
    })
}

fn load_config_from_vault(platform: &str) -> Result<Option<GatewayConfig>, String> {
    let normalized = platform.trim().to_ascii_lowercase();
    if !GATEWAY_PLATFORMS.contains(&normalized.as_str()) {
        return Err(format!("unsupported gateway platform '{platform}'"));
    }
    let raw = crate::secrets::read_secret_internal(&config_secret_name(&normalized));
    match raw {
        None => Ok(None),
        Some(text) => {
            let mut cfg: GatewayConfig = serde_json::from_str(&text)
                .map_err(|e| format!("stored gateway config is invalid: {e}"))?;
            cfg.platform = normalized;
            validate_config(&cfg)?;
            Ok(Some(cfg))
        }
    }
}

#[tauri::command]
pub fn gateway_configs_list() -> Result<Vec<GatewayConfig>, String> {
    let mut out = Vec::new();
    for platform in GATEWAY_PLATFORMS {
        if let Some(cfg) = load_config_from_vault(platform)? {
            out.push(cfg);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn gateway_config_get(platform: String) -> Result<Option<GatewayConfig>, String> {
    load_config_from_vault(&platform)
}

#[tauri::command]
pub fn gateway_config_set(
    lock: State<'_, SecretVaultLock>,
    config: GatewayConfig,
) -> Result<GatewayConfig, String> {
    validate_config(&config)?;
    let mut clean = config;
    clean.platform = clean.platform.trim().to_ascii_lowercase();
    clean.workspace_id = clean.workspace_id.trim().to_string();
    clean.vault_key_ref = clean.vault_key_ref.trim().to_string();
    clean.allowed_senders = clean
        .allowed_senders
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let serialized = serde_json::to_string(&clean).map_err(|e| format!("serialize gateway config: {e}"))?;
    write_secret_internal(&config_secret_name(&clean.platform), &serialized)?;
    Ok(clean)
}

#[tauri::command]
pub fn gateway_credential_set(
    lock: State<'_, SecretVaultLock>,
    platform: String,
    value: String,
    signing: Option<bool>,
) -> Result<SecretMeta, String> {
    let normalized = platform.trim().to_ascii_lowercase();
    if !GATEWAY_PLATFORMS.contains(&normalized.as_str()) {
        return Err(format!("unsupported gateway platform '{platform}'"));
    }
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let name = if signing.unwrap_or(false) {
        format!("gateway_{normalized}_signing")
    } else {
        default_credential_secret(&normalized)
    };
    write_secret_internal(&name, value.trim())
}

fn preview_route(config: &GatewayConfig, sender: &str) -> Result<GatewayIngestSummary, String> {
    validate_config(config)?;
    let allowed = is_sender_allowed(config, sender);
    Ok(GatewayIngestSummary {
        platform: config.platform.clone(),
        accepted: usize::from(allowed),
        rejected: usize::from(!allowed),
        jobs: Vec::new(),
    })
}

#[tauri::command]
pub fn gateway_ingest_webhook(
    jobs: State<'_, JobQueueState>,
    engine: State<'_, AgentEngineState>,
    store: State<'_, AgentStoreState>,
    platform: String,
    headers: HashMap<String, String>,
    body: String,
    dry_run: Option<bool>,
) -> Result<GatewayIngestSummary, String> {
    let config = load_config_from_vault(&platform)?
        .ok_or_else(|| format!("gateway '{platform}' is not configured"))?;
    // A simulated sender never touches credentials, the job queue or any adapter.
    if dry_run.unwrap_or(false) {
        return preview_route(&config, &body);
    }
    let adapter = adapter_for(&config.platform)?;
    let credential = load_credential(&config)?;
    ingest_payload(
        jobs.inner().clone(),
        engine.inner().clone(),
        store.inner().clone(),
        config,
        adapter,
        credential,
        &headers,
        &body,
    )
}

/// HTTP-facing gateway dispatch used by the local webhook server (Issue #454).
pub struct GatewayHttpReply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
}

#[allow(clippy::too_many_arguments)]
pub fn dispatch_gateway_http(
    config: &GatewayConfig,
    adapter: Arc<dyn GatewayAdapter>,
    credential: &GatewayCredential,
    jobs: JobQueueState,
    engine: AgentEngineState,
    store: AgentStoreState,
    headers: &HashMap<String, String>,
    body: &str,
) -> Result<GatewayHttpReply, String> {
    validate_config(config)?;
    if !config.enabled {
        return Err("gateway is disabled".into());
    }
    if config.platform.eq_ignore_ascii_case("discord") && discord_is_ping_body(body) {
        // Discord PING interactions must be signature-verified before PONG.
        verify_discord_signature(headers, body, credential.signing_secret.as_deref())?;
        return Ok(GatewayHttpReply {
            status: 200,
            content_type: "application/json",
            body: r#"{"type":1}"#.to_string(),
        });
    }
    let summary = ingest_payload(
        jobs, engine, store, config.clone(), adapter, credential.clone(), headers, body,
    )?;
    Ok(GatewayHttpReply {
        status: 200,
        content_type: "application/json",
        body: serde_json::to_string(&summary)
            .map_err(|e| format!("gateway response encode failed: {e}"))?,
    })
}

/// Loads the platform config + credential from the Secret Vault and dispatches
/// one inbound HTTP webhook payload.
pub fn gateway_http_ingest(
    platform: &str,
    jobs: JobQueueState,
    engine: AgentEngineState,
    store: AgentStoreState,
    headers: &HashMap<String, String>,
    body: &str,
) -> Result<GatewayHttpReply, String> {
    let normalized = platform.trim().to_ascii_lowercase();
    if !GATEWAY_PLATFORMS.contains(&normalized.as_str()) {
        return Err(format!("unsupported gateway platform '{platform}'"));
    }
    let config = load_config_from_vault(&normalized)?
        .ok_or_else(|| format!("gateway '{normalized}' is not configured"))?;
    let adapter = adapter_for(&config.platform)?;
    let credential = load_credential(&config)?;
    dispatch_gateway_http(
        &config, adapter, &credential, jobs, engine, store, headers, body,
    )
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push(((hi << 4) | lo) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query_pairs(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        out.insert(percent_decode(k), percent_decode(v));
    }
    out
}

pub fn verify_whatsapp_challenge(query: &str, expected_token: &str) -> Result<String, String> {
    let params = parse_query_pairs(query);
    let mode = params.get("hub.mode").map(String::as_str).unwrap_or("");
    let token = params.get("hub.verify_token").map(String::as_str).unwrap_or("");
    let challenge = params.get("hub.challenge").map(String::as_str).unwrap_or("");
    if mode != "subscribe" {
        return Err("whatsapp challenge mode must be subscribe".into());
    }
    if challenge.is_empty() || challenge.len() > 1024 {
        return Err("whatsapp challenge is missing or too long".into());
    }
    let expected = expected_token.trim();
    if expected.is_empty() {
        return Err("whatsapp webhook verification token is not configured".into());
    }
    if !constant_time_eq(token, expected) {
        return Err("whatsapp challenge verification token mismatch".into());
    }
    Ok(challenge.to_string())
}

/// WhatsApp Cloud API GET webhook challenge verification. Fails closed unless
/// the configured webhook verification token matches `hub.verify_token`.
pub fn whatsapp_verify_challenge(query: &str) -> Result<String, String> {
    let config = load_config_from_vault("whatsapp")?
        .ok_or_else(|| "gateway 'whatsapp' is not configured".to_string())?;
    if !config.enabled {
        return Err("gateway is disabled".into());
    }
    let credential = load_credential(&config)?;
    let expected = credential
        .signing_secret
        .as_deref()
        .ok_or_else(|| "whatsapp webhook verification token is not configured".to_string())?;
    verify_whatsapp_challenge(query, expected)
}

/// Persisted Telegram `last_update_id` offset (Issue #454).
pub fn load_telegram_offset(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT last_update_id FROM gateway_telegram_state WHERE id = 1",
        [],
        |row| row.get(0),
    )
    .optional()
    .map(|v| v.unwrap_or(0))
    .map_err(|e| format!("telegram offset load failed: {e}"))
}

pub fn save_telegram_offset(conn: &Connection, update_id: i64) -> Result<(), String> {
    conn.execute(
        "INSERT INTO gateway_telegram_state (id, last_update_id, updated_at)
         VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET
            last_update_id = excluded.last_update_id,
            updated_at = excluded.updated_at",
        params![update_id, now_epoch_ms_i64()],
    )
    .map(|_| ())
    .map_err(|e| format!("telegram offset save failed: {e}"))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramPollingStatus {
    pub running: bool,
    pub last_update_id: i64,
    pub last_error: Option<String>,
}

pub struct TelegramPollingState {
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    thread: Mutex<Option<thread::JoinHandle<()>>>,
    last_error: Arc<Mutex<Option<String>>>,
    last_update_id: Arc<AtomicI64>,
}

impl Default for TelegramPollingState {
    fn default() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(false)),
            thread: Mutex::new(None),
            last_error: Arc::new(Mutex::new(None)),
            last_update_id: Arc::new(AtomicI64::new(0)),
        }
    }
}

impl TelegramPollingState {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        let taken = self.thread.lock().ok().and_then(|mut g| g.take());
        if let Some(t) = taken {
            let _ = t.join();
        }
        self.running.store(false, Ordering::Relaxed);
    }

    fn status(&self) -> TelegramPollingStatus {
        TelegramPollingStatus {
            running: self.running.load(Ordering::Relaxed),
            last_update_id: self.last_update_id.load(Ordering::Relaxed),
            last_error: self.last_error.lock().ok().and_then(|g| g.clone()),
        }
    }
}

fn set_poll_error(slot: &Arc<Mutex<Option<String>>>, err: Option<String>) {
    if let Ok(mut g) = slot.lock() {
        *g = err;
    }
}

#[allow(clippy::too_many_arguments)]
fn run_telegram_poll_loop(
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    last_error: Arc<Mutex<Option<String>>>,
    last_update_id: Arc<AtomicI64>,
    jobs: JobQueueState,
    engine: AgentEngineState,
    store: AgentStoreState,
    config: GatewayConfig,
    credential: GatewayCredential,
    adapter: Arc<dyn GatewayAdapter>,
) {
    let client = match Client::builder().timeout(Duration::from_secs(15)).build() {
        Ok(c) => c,
        Err(e) => {
            set_poll_error(&last_error, Some(format!("telegram HTTP client failed: {e}")));
            running.store(false, Ordering::Relaxed);
            return;
        }
    };
    let token = credential.token.trim().to_string();
    while !stop.load(Ordering::Relaxed) {
        let offset = last_update_id.load(Ordering::Relaxed) + 1;
        let url = format!(
            "https://api.telegram.org/bot{token}/getUpdates?timeout=5&offset={offset}&allowed_updates=%5B%22message%22%5D"
        );
        let resp = match client.get(&url).send() {
            Ok(r) => r,
            Err(e) => {
                set_poll_error(&last_error, Some(format!("telegram getUpdates failed: {e}")));
                thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        if !resp.status().is_success() {
            set_poll_error(
                &last_error,
                Some(format!("telegram getUpdates returned {}", resp.status())),
            );
            thread::sleep(Duration::from_secs(2));
            continue;
        }
        let resp_text = match resp.text() {
            Ok(t) => t,
            Err(e) => {
                set_poll_error(&last_error, Some(format!("telegram response read failed: {e}")));
                thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        let value: Value = match serde_json::from_str(&resp_text) {
            Ok(v) => v,
            Err(e) => {
                set_poll_error(&last_error, Some(format!("telegram response invalid: {e}")));
                thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        if value.get("ok").and_then(Value::as_bool) != Some(true) {
            let desc = value
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("unknown error");
            set_poll_error(&last_error, Some(format!("telegram API error: {desc}")));
            thread::sleep(Duration::from_secs(2));
            continue;
        }
        set_poll_error(&last_error, None);
        let updates = value
            .get("result")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut highest: Option<i64> = None;
        for update in &updates {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let Some(update_id) = update.get("update_id").and_then(Value::as_i64) else {
                continue;
            };
            if update_id < offset {
                highest = Some(highest.map_or(update_id, |h| h.max(update_id)));
                continue;
            }
            let Ok(body) = serde_json::to_string(update) else {
                continue;
            };
            if let Err(e) = ingest_payload(
                jobs.clone(),
                engine.clone(),
                store.clone(),
                config.clone(),
                Arc::clone(&adapter),
                credential.clone(),
                &HashMap::new(),
                &body,
            ) {
                set_poll_error(&last_error, Some(format!("telegram update {update_id}: {e}")));
            }
            highest = Some(highest.map_or(update_id, |h| h.max(update_id)));
        }
        if let Some(uid) = highest {
            last_update_id.store(uid, Ordering::Relaxed);
            if let Ok(conn) = jobs.0.lock() {
                let _ = save_telegram_offset(&conn, uid);
            }
        }
        if updates.is_empty() {
            thread::sleep(Duration::from_millis(200));
        }
    }
    running.store(false, Ordering::Relaxed);
}

#[tauri::command]
pub fn gateway_telegram_poll_status(state: State<'_, TelegramPollingState>) -> TelegramPollingStatus {
    state.status()
}

#[tauri::command]
pub fn gateway_telegram_poll_start(
    jobs: State<'_, JobQueueState>,
    engine: State<'_, AgentEngineState>,
    store: State<'_, AgentStoreState>,
    state: State<'_, TelegramPollingState>,
) -> Result<TelegramPollingStatus, String> {
    if state.running.load(Ordering::Relaxed) {
        return Ok(state.status());
    }
    let config = load_config_from_vault("telegram")?
        .ok_or_else(|| "gateway 'telegram' is not configured".to_string())?;
    if !config.enabled {
        return Err("telegram gateway is disabled".into());
    }
    validate_config(&config)?;
    let credential = load_credential(&config)?;
    if credential.token.trim().is_empty() {
        return Err("telegram bot token is missing from Secret Vault".into());
    }
    let initial_offset = {
        let conn = jobs.0.lock().map_err(|_| "jobs lock poisoned")?;
        load_telegram_offset(&conn)?
    };
    state.last_update_id.store(initial_offset, Ordering::Relaxed);
    set_poll_error(&state.last_error, None);
    state.stop.store(false, Ordering::Relaxed);
    state.running.store(true, Ordering::Relaxed);

    let adapter = adapter_for("telegram")?;
    let stop = state.stop.clone();
    let running = state.running.clone();
    let last_error = state.last_error.clone();
    let last_update_id = state.last_update_id.clone();
    let jobs_inner = jobs.inner().clone();
    let engine_inner = engine.inner().clone();
    let store_inner = store.inner().clone();
    let thread = thread::spawn(move || {
        run_telegram_poll_loop(
            stop,
            running,
            last_error,
            last_update_id,
            jobs_inner,
            engine_inner,
            store_inner,
            config,
            credential,
            adapter,
        );
    });
    if let Ok(mut slot) = state.thread.lock() {
        *slot = Some(thread);
    }
    Ok(state.status())
}

#[tauri::command]
pub fn gateway_telegram_poll_stop(state: State<'_, TelegramPollingState>) -> TelegramPollingStatus {
    state.stop();
    state.status()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_store::list_sessions;
    use std::fs;
    use std::path::PathBuf;

    fn temp_paths(tag: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "kova-gateway-{tag}-{}-{}",
            std::process::id(),
            now_epoch_ms_i64()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        (base.join("jobs.db"), base.join("agent_engine.sqlite"))
    }

    #[test]
    fn preview_checks_sender_and_never_creates_jobs() {
        let mut cfg = test_config();
        let ok = preview_route(&cfg, "1001").unwrap();
        assert_eq!(ok.accepted, 1);
        assert!(ok.jobs.is_empty());
        assert_eq!(preview_route(&cfg, "unknown").unwrap().rejected, 1);
        cfg.enabled = false;
        assert_eq!(preview_route(&cfg, "1001").unwrap().rejected, 1);
    }

    fn test_config() -> GatewayConfig {
        GatewayConfig {
            platform: "telegram".into(),
            enabled: true,
            vault_key_ref: "gateway_telegram_token".into(),
            webhook_secret_ref: None,
            allowed_senders: vec!["1001".into(), "U2".into()],
            workspace_id: "gateway_ws".into(),
            repo_cwd: "/tmp/gateway-repo".into(),
            provider: "openai-api".into(),
            model: "gpt-5".into(),
            permission_mode: "ask".into(),
            account_id: None,
        }
    }

    fn inbound(sender: &str, chat: &str, thread: Option<&str>, id: &str, text: &str) -> InboundMessage {
        InboundMessage {
            platform: "telegram".into(),
            sender_id: sender.into(),
            chat_id: chat.into(),
            thread_id: thread.map(ToString::to_string),
            message_id: id.into(),
            text: text.into(),
        }
    }

    #[test]
    fn allowlist_is_deny_by_default_and_rejects_wildcards() {
        let mut cfg = test_config();
        assert!(is_sender_allowed(&cfg, "1001"));
        assert!(!is_sender_allowed(&cfg, "9999"));
        assert!(!is_sender_allowed(&cfg, ""));

        cfg.allowed_senders = vec![];
        assert!(!is_sender_allowed(&cfg, "1001"));

        cfg.allowed_senders = vec!["*".into()];
        assert!(!is_sender_allowed(&cfg, "1001"));
        assert!(validate_config(&cfg).is_err());

        cfg.allowed_senders = vec!["1001".into()];
        cfg.enabled = false;
        assert!(!is_sender_allowed(&cfg, "1001"));
        assert!(authorize_sender(&cfg, "1001").is_err());
    }

    #[test]
    fn routing_enforces_allowlist_and_keeps_session_continuity_per_chat_thread() {
        let (jobs_path, store_path) = temp_paths("routing");
        let conn = crate::job_queue::open_jobs_db(&jobs_path).unwrap();
        let store = AgentStoreState::open(&store_path).unwrap();
        let cfg = test_config();

        // Denied sender creates no job and no session.
        assert!(route_message(&conn, &store, &cfg, &inbound("9999", "chat-a", None, "m0", "hello")).is_err());
        let job_count: i64 = conn.query_row("SELECT COUNT(*) FROM jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(job_count, 0);
        {
            let sc = store.0.lock().unwrap();
            assert!(list_sessions(&sc, "gateway_ws").unwrap().is_empty());
        }

        let r1 = route_message(&conn, &store, &cfg, &inbound("1001", "chat-a", None, "m1", "first")).unwrap();
        let r2 = route_message(&conn, &store, &cfg, &inbound("1001", "chat-a", None, "m2", "second")).unwrap();
        assert_eq!(r1.session_id, r2.session_id, "same chat should reuse session");
        assert_ne!(r1.job_id, r2.job_id);
        assert_eq!(r1.thread_key, "");

        // Different thread/topic in the same chat gets its own session.
        let r3 = route_message(
            &conn,
            &store,
            &cfg,
            &inbound("1001", "chat-a", Some("topic-7"), "m3", "other topic"),
        )
        .unwrap();
        assert_ne!(r3.session_id, r1.session_id);

        // Different chat gets its own session.
        let r4 = route_message(&conn, &store, &cfg, &inbound("U2", "chat-b", None, "m4", "hi")).unwrap();
        assert_ne!(r4.session_id, r1.session_id);

        let job_count: i64 = conn.query_row("SELECT COUNT(*) FROM jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(job_count, 4);
        let (status, ws): (String, String) = conn
            .query_row("SELECT status, workspace_id FROM jobs WHERE id = ?1", params![r1.job_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(status, "running");
        assert_eq!(ws, "gateway_ws");

        // Mapping table has exactly 3 chat/thread keys.
        let threads: i64 = conn.query_row("SELECT COUNT(*) FROM gateway_threads", [], |r| r.get(0)).unwrap();
        assert_eq!(threads, 3);
        let _ = fs::remove_dir_all(jobs_path.parent().unwrap());
    }

    #[test]
    fn adapters_parse_platform_payloads_and_verify_signatures() {
        let cfg = test_config();
        let cred = GatewayCredential {
            token: "token".into(),
            signing_secret: None,
        };
        let tg = TelegramAdapter
            .parse_inbound(
                &HashMap::new(),
                r#"{"update_id":1,"message":{"message_id":9,"from":{"id":1001},"chat":{"id":55},"message_thread_id":7,"text":"  hello  "}}"#,
                &cfg,
                &cred,
            )
            .unwrap();
        assert_eq!(tg.len(), 1);
        assert_eq!(tg[0].sender_id, "1001");
        assert_eq!(tg[0].chat_id, "55");
        assert_eq!(tg[0].thread_id.as_deref(), Some("7"));
        assert_eq!(tg[0].text, "hello");

        let dc = DiscordAdapter
            .parse_inbound(
                &HashMap::new(),
                r#"{"id":"m1","channel_id":"c9","author":{"id":"u3","bot":false},"content":"status?"}"#,
                &cfg,
                &cred,
            )
            .unwrap();
        assert_eq!(dc[0].sender_id, "u3");
        assert_eq!(dc[0].chat_id, "c9");

        let slack_body = r#"{"type":"event_callback","event":{"type":"message","user":"U2","channel":"C1","text":"deploy","ts":"1.2","thread_ts":"1.0"}}"#;
        let secret = "slack-secret";
        let ts = now_unix_secs().to_string();
        let base = format!("v0:{ts}:{slack_body}");
        let sig = hmac_sha256_hex(secret.as_bytes(), base.as_bytes());
        let mut headers = HashMap::new();
        headers.insert("X-Slack-Request-Timestamp".to_string(), ts.clone());
        headers.insert("X-Slack-Signature".to_string(), format!("v0={sig}"));
        let slack_cred = GatewayCredential {
            token: "x".into(),
            signing_secret: Some(secret.into()),
        };
        let sl = SlackAdapter.parse_inbound(&headers, slack_body, &cfg, &slack_cred).unwrap();
        assert_eq!(sl[0].thread_id.as_deref(), Some("1.0"));
        assert_eq!(sl[0].sender_id, "U2");
        let mut bad = headers.clone();
        bad.insert("X-Slack-Signature".into(), "v0=deadbeef".into());
        assert!(SlackAdapter.parse_inbound(&bad, slack_body, &cfg, &slack_cred).is_err());

        // Stale timestamp (> 5 minutes) is rejected even with a valid signature.
        let stale_ts = (now_unix_secs() - 301).to_string();
        let stale_base = format!("v0:{stale_ts}:{slack_body}");
        let stale_sig = hmac_sha256_hex(secret.as_bytes(), stale_base.as_bytes());
        let mut stale = HashMap::new();
        stale.insert("X-Slack-Request-Timestamp".to_string(), stale_ts.clone());
        stale.insert("X-Slack-Signature".to_string(), format!("v0={stale_sig}"));
        assert!(verify_slack_signature(&stale, slack_body, Some(secret), now_unix_secs()).is_err());
        let fixed_now: i64 = 1_700_000_000;
        let old_ts = fixed_now - 301;
        let old_base = format!("v0:{old_ts}:{slack_body}");
        let old_sig = hmac_sha256_hex(secret.as_bytes(), old_base.as_bytes());
        let mut old_headers = HashMap::new();
        old_headers.insert("x-slack-request-timestamp".into(), old_ts.to_string());
        old_headers.insert("x-slack-signature".into(), format!("v0={old_sig}"));
        assert!(verify_slack_signature(&old_headers, slack_body, Some(secret), fixed_now).is_err());
        let fresh_ts = fixed_now - 10;
        let fresh_base = format!("v0:{fresh_ts}:{slack_body}");
        let fresh_sig = hmac_sha256_hex(secret.as_bytes(), fresh_base.as_bytes());
        let mut fresh_headers = HashMap::new();
        fresh_headers.insert("x-slack-request-timestamp".into(), fresh_ts.to_string());
        fresh_headers.insert("x-slack-signature".into(), format!("v0={fresh_sig}"));
        assert!(verify_slack_signature(&fresh_headers, slack_body, Some(secret), fixed_now).is_ok());

        let wa_body = r#"{"entry":[{"changes":[{"value":{"messages":[{"from":"15551234567","id":"wamid.1","text":{"body":"ping"}}]}}]}]}"#;
        let wa_secret = "wa-secret";
        let wa_sig = hmac_sha256_hex(wa_secret.as_bytes(), wa_body.as_bytes());
        let mut wa_headers = HashMap::new();
        wa_headers.insert("X-Hub-Signature-256".into(), format!("sha256={wa_sig}"));
        let wa_cred = GatewayCredential {
            token: "x".into(),
            signing_secret: Some(wa_secret.into()),
        };
        let wa = WhatsAppAdapter.parse_inbound(&wa_headers, wa_body, &cfg, &wa_cred).unwrap();
        assert_eq!(wa[0].sender_id, "15551234567");
        assert_eq!(wa[0].text, "ping");
    }

    #[test]
    fn ingest_payload_rejects_unknown_platform_and_denies_default() {
        let (jobs_path, store_path) = temp_paths("ingest");
        let jobs = JobQueueState(Arc::new(std::sync::Mutex::new(
            crate::job_queue::open_jobs_db(&jobs_path).unwrap(),
        )));
        let store = AgentStoreState::open(&store_path).unwrap();
        let engine = AgentEngineState::default();
        let mut cfg = test_config();
        cfg.allowed_senders = vec![];
        let adapter = adapter_for("telegram").unwrap();
        let cred = GatewayCredential {
            token: "t".into(),
            signing_secret: None,
        };
        let body = r#"{"message":{"message_id":1,"from":{"id":1001},"chat":{"id":5},"text":"hi"}}"#;
        let summary = ingest_payload(
            jobs,
            engine,
            store,
            cfg,
            adapter,
            cred,
            &HashMap::new(),
            body,
        )
        .unwrap();
        assert_eq!(summary.accepted, 0);
        assert_eq!(summary.rejected, 1);
        assert!(summary.jobs.is_empty());
        let _ = fs::remove_dir_all(jobs_path.parent().unwrap());
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn whatsapp_challenge_handshake_verifies_token_and_returns_challenge() {
        let query = "hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=challenge%20123";
        assert_eq!(
            verify_whatsapp_challenge(query, "wa-verify").unwrap(),
            "challenge 123"
        );
        assert!(verify_whatsapp_challenge(query, "wrong-token").is_err());
        assert!(verify_whatsapp_challenge(
            "hub.mode=subscribe&hub.verify_token=&hub.challenge=x",
            "wa-verify"
        )
        .is_err());
        assert!(verify_whatsapp_challenge(
            "hub.mode=other&hub.verify_token=wa-verify&hub.challenge=x",
            "wa-verify"
        )
        .is_err());
        assert!(verify_whatsapp_challenge(query, "").is_err());
    }

    #[test]
    fn telegram_offset_tracking_persists_last_update_id() {
        let (jobs_path, _) = temp_paths("telegram-offset");
        let conn = crate::job_queue::open_jobs_db(&jobs_path).unwrap();
        assert_eq!(load_telegram_offset(&conn).unwrap(), 0);
        save_telegram_offset(&conn, 41).unwrap();
        assert_eq!(load_telegram_offset(&conn).unwrap(), 41);
        save_telegram_offset(&conn, 42).unwrap();
        assert_eq!(load_telegram_offset(&conn).unwrap(), 42);
        // Reopen from disk to prove persistence.
        drop(conn);
        let reopened = crate::job_queue::open_jobs_db(&jobs_path).unwrap();
        assert_eq!(load_telegram_offset(&reopened).unwrap(), 42);
        let _ = fs::remove_dir_all(jobs_path.parent().unwrap());
    }

    #[test]
    fn discord_interaction_signature_and_ping_pong_dispatch() {
        use ring::signature::KeyPair;
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let keypair = ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let public_hex = hex(keypair.public_key().as_ref());
        let body = r#"{"type":1}"#;
        let ts = "1700000000";
        let sig = hex(keypair.sign(format!("{ts}{body}").as_bytes()).as_ref());
        let mut headers = HashMap::new();
        headers.insert("x-signature-ed25519".into(), sig.clone());
        headers.insert("x-signature-timestamp".into(), ts.into());

        let (jobs_path, store_path) = temp_paths("discord-ping");
        let jobs = JobQueueState(Arc::new(std::sync::Mutex::new(
            crate::job_queue::open_jobs_db(&jobs_path).unwrap(),
        )));
        let store = AgentStoreState::open(&store_path).unwrap();
        let engine = AgentEngineState::default();
        let mut cfg = test_config();
        cfg.platform = "discord".into();
        let cred = GatewayCredential {
            token: "token".into(),
            signing_secret: Some(public_hex.clone()),
        };
        let reply = dispatch_gateway_http(
            &cfg,
            adapter_for("discord").unwrap(),
            &cred,
            jobs.clone(),
            engine.clone(),
            store.clone(),
            &headers,
            body,
        )
        .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, r#"{"type":1}"#);

        let mut bad = headers.clone();
        bad.insert("x-signature-ed25519".into(), hex(&[0u8; 64]));
        assert!(dispatch_gateway_http(
            &cfg,
            adapter_for("discord").unwrap(),
            &cred,
            jobs.clone(),
            engine.clone(),
            store.clone(),
            &bad,
            body,
        )
        .is_err());

        let missing = HashMap::new();
        assert!(dispatch_gateway_http(
            &cfg,
            adapter_for("discord").unwrap(),
            &cred,
            jobs,
            engine,
            store,
            &missing,
            body,
        )
        .is_err());
        let _ = fs::remove_dir_all(jobs_path.parent().unwrap());
    }

    #[test]
    fn http_dispatch_rejects_unknown_platform_and_denied_senders() {
        let (jobs_path, store_path) = temp_paths("http-dispatch");
        let jobs = JobQueueState(Arc::new(std::sync::Mutex::new(
            crate::job_queue::open_jobs_db(&jobs_path).unwrap(),
        )));
        let store = AgentStoreState::open(&store_path).unwrap();
        let engine = AgentEngineState::default();
        assert!(gateway_http_ingest(
            "carrier-pigeon",
            jobs.clone(),
            engine.clone(),
            store.clone(),
            &HashMap::new(),
            "{}",
        )
        .is_err());

        let mut cfg = test_config();
        cfg.allowed_senders = vec![];
        let cred = GatewayCredential {
            token: "t".into(),
            signing_secret: None,
        };
        let body = r#"{"message":{"message_id":1,"from":{"id":1001},"chat":{"id":5},"text":"hi"}}"#;
        let reply = dispatch_gateway_http(
            &cfg,
            adapter_for("telegram").unwrap(),
            &cred,
            jobs,
            engine,
            store,
            &HashMap::new(),
            body,
        )
        .unwrap();
        assert_eq!(reply.status, 200);
        let summary: GatewayIngestSummary = serde_json::from_str(&reply.body).unwrap();
        assert_eq!(summary.accepted, 0);
        assert_eq!(summary.rejected, 1);
        let _ = fs::remove_dir_all(jobs_path.parent().unwrap());
    }
}
