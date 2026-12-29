use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_VAULT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_VAULT_ENTRIES: usize = 128;
const MAX_SECRET_BYTES: usize = 16 * 1024;
const KEYCHAIN_SERVICE: &str = "kova-agent";

const VAULT_ENC_PREFIX: &str = "enc:v1:";

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct SecretVaultLock(pub(crate) Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum StorageKind {
    #[default]
    FileVault,
    OsKeychain,
}

#[derive(Serialize, Deserialize, Clone)]
struct VaultEntry {
    #[serde(default)]
    value: String,
    updated_at: u64,
    #[serde(default)]
    storage: StorageKind,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SecretMeta {
    pub name: String,
    pub present: bool,
    pub updated_at: u64,
    pub storage: &'static str,
}

fn storage_label(kind: &StorageKind) -> &'static str {
    match kind {
        StorageKind::OsKeychain => "os-keychain",
        StorageKind::FileVault => "file-vault",
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_secret_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 160
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn vault_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "Unable to locate config dir".to_string())?;
    Ok(base.join("kova-agent").join("secrets.vault.json"))
}

fn read_vault(path: &Path) -> Result<BTreeMap<String, VaultEntry>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(format!("Failed inspecting secret vault: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("Refusing to read secret vault through symlink".to_string());
    }
    if !meta.is_file() {
        return Err("Secret vault path is not a regular file".to_string());
    }
    let file = File::open(path).map_err(|e| format!("Failed opening secret vault: {e}"))?;
    let mut buf = Vec::new();
    file.take(MAX_VAULT_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading secret vault: {e}"))?;
    if buf.len() as u64 > MAX_VAULT_BYTES {
        return Err("Secret vault exceeds size limit".to_string());
    }
    serde_json::from_slice(&buf).map_err(|e| format!("Invalid secret vault JSON: {e}"))
}

fn write_vault(path: &Path, map: &BTreeMap<String, VaultEntry>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("Failed securing config dir perms: {e}"))?;
        }
    }
    let serialized =
        serde_json::to_string_pretty(map).map_err(|e| format!("Serialize vault error: {e}"))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{seq}", std::process::id()));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("Failed creating secure temp vault: {e}"))?;
    if let Err(e) = file
        .write_all(serialized.as_bytes())
        .and_then(|_| file.sync_all())
    {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Temp vault write failed: {e}"));
    }
    drop(file);

    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Vault atomic rename failed: {e}")
    })
}

fn vault_key_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "Unable to locate config dir".to_string())?;
    Ok(base.join("kova-agent").join(".vault.key"))
}

fn load_or_create_vault_key_at(key_path: &Path) -> Result<[u8; 32], String> {
    match fs::symlink_metadata(key_path) {
        Ok(m) => {
            if m.file_type().is_symlink() || !m.is_file() {
                return Err("Vault key path is not a regular file".into());
            }
            let mut buf = Vec::new();
            File::open(key_path)
                .map_err(|e| format!("Failed opening vault key: {e}"))?
                .take(65)
                .read_to_end(&mut buf)
                .map_err(|e| format!("Failed reading vault key: {e}"))?;
            let key: [u8; 32] = buf.try_into().map_err(|_| "Vault key has invalid length".to_string())?;
            Ok(key)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = key_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
            let mut key = [0u8; 32];
            getrandom::getrandom(&mut key).map_err(|e| format!("RNG failure: {e}"))?;
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = key_path.with_extension(format!("tmp-{}-{seq}", std::process::id()));
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp).map_err(|e| format!("Failed creating vault key: {e}"))?;
            if let Err(e) = f.write_all(&key).and_then(|_| f.sync_all()) {
                let _ = fs::remove_file(&tmp);
                return Err(format!("Vault key write failed: {e}"));
            }
            drop(f);
            if let Err(e) = fs::rename(&tmp, key_path) {
                let _ = fs::remove_file(&tmp);
                // Lost a race with another writer: use theirs.
                if let Ok(m) = fs::read(key_path) {
                    if let Ok(k) = <[u8; 32]>::try_from(m) {
                        return Ok(k);
                    }
                }
                return Err(format!("Vault key rename failed: {e}"));
            }
            Ok(key)
        }
        Err(e) => Err(format!("Failed inspecting vault key: {e}")),
    }
}

fn encrypt_vault_value(key: &[u8; 32], plaintext: &str) -> Result<String, String> {
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|e| format!("RNG failure: {e}"))?;
    let ct = ChaCha20Poly1305::new(key.into())
        .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
        .map_err(|_| "Vault encryption failed".to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ct);
    Ok(format!(
        "{VAULT_ENC_PREFIX}{}",
        base64::engine::general_purpose::STANDARD.encode(blob)
    ))
}

fn decrypt_vault_value(key: &[u8; 32], stored: &str) -> Result<String, String> {
    let Some(b64) = stored.strip_prefix(VAULT_ENC_PREFIX) else {
        return Ok(stored.to_string());
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| "Vault entry is not valid base64".to_string())?;
    if bytes.len() <= 12 {
        return Err("Vault entry too short".into());
    }
    let (nonce, ct) = bytes.split_at(12);
    let pt = ChaCha20Poly1305::new(key.into())
        .decrypt(Nonce::from_slice(nonce), ct)
        .map_err(|_| "Vault entry failed authentication".to_string())?;
    String::from_utf8(pt).map_err(|_| "Vault entry is not UTF-8".to_string())
}

pub(crate) fn redact_secret_values(text: &str, secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for s in secrets.iter().filter(|s| s.len() >= 6) {
        out = out.replace(*s, "[REDACTED]");
    }
    out
}

/// Automatically scrubs common credential/token patterns (GitHub tokens, OpenAI/Anthropic/
/// Google/Slack/GitLab/npm/PyPI/HuggingFace/AWS keys, Bearer tokens, PEM private keys,
/// and secret env assignments) so raw credentials are never displayed in chat or tool logs.
pub(crate) fn scrub_credential_patterns(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    // 1. Redact PEM private key blocks
    let mut stage = text.to_string();
    while let Some(start) = stage.find("-----BEGIN ") {
        let rest = &stage[start..];
        let Some(header_rel) = rest["-----BEGIN ".len()..].find("-----") else {
            break;
        };
        let header_end = "-----BEGIN ".len() + header_rel + 5;
        let header = &rest[..header_end];
        if !header.contains("PRIVATE KEY") {
            break;
        }
        if let Some(end_marker) = rest.find("-----END ") {
            let after_end = end_marker + "-----END ".len();
            if let Some(tail) = rest[after_end..].find("-----") {
                let end_pos = start + after_end + tail + 5;
                stage.replace_range(start..end_pos.min(stage.len()), "[REDACTED_PRIVATE_KEY]");
                continue;
            }
        }
        break;
    }

    // 2. Redact known token prefixes
    const PREFIXES: &[(&str, usize)] = &[
        ("github_pat_", 16),
        ("sk-or-v1-", 16),
        ("sk-proj-", 16),
        ("sk-ant-", 16),
        ("sk-live-", 16),
        ("sk-test-", 16),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghu_", 16),
        ("ghs_", 16),
        ("ghr_", 16),
        ("glpat-", 16),
        ("xoxb-", 16),
        ("xoxp-", 16),
        ("xoxa-", 16),
        ("xoxr-", 16),
        ("xoxs-", 16),
        ("npm_", 16),
        ("pypi-", 16),
        ("hf_", 16),
        ("AIza", 20),
        ("AKIA", 16),
        ("ASIA", 16),
        ("sk-", 20),
    ];
    let mut out = String::with_capacity(stage.len());
    let mut i = 0;
    let bytes = stage.as_bytes();
    while i < bytes.len() {
        let slice = &stage[i..];
        let mut matched = false;
        let prev_is_word = i > 0
            && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if !prev_is_word {
            for &(prefix, min_tail) in PREFIXES {
                if let Some(tail) = slice.strip_prefix(prefix) {
                    let tail_len = tail
                        .bytes()
                        .take_while(|b| {
                            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
                        })
                        .count();
                    if tail_len >= min_tail {
                        out.push_str("[REDACTED_SECRET]");
                        i += prefix.len() + tail_len;
                        matched = true;
                        break;
                    }
                }
            }
        }
        if !matched {
            if let Some(tail) = slice.strip_prefix("Bearer ") {
                let tail_len = tail
                    .bytes()
                    .take_while(|b| !b.is_ascii_whitespace() && *b != b'"' && *b != b'\'' && *b != b',')
                    .count();
                if tail_len >= 20 && !tail.starts_with("[REDACTED") {
                    out.push_str("Bearer [REDACTED_SECRET]");
                    i += 7 + tail_len;
                    matched = true;
                }
            }
        }
        if !matched {
            let ch = slice.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    // 3. Redact secret env/config assignments line by line
    let mut final_lines = Vec::with_capacity(out.lines().count().max(1));
    for line in out.split('\n') {
        if let Some((lhs, rhs)) = line.split_once('=').or_else(|| line.split_once(':')) {
            let sep = if line[lhs.len()..].starts_with('=') { '=' } else { ':' };
            let key_upper = lhs
                .trim()
                .trim_matches(|c| matches!(c, '"' | '\'' | '`'))
                .to_ascii_uppercase();
            let is_secret_key = key_upper.ends_with("_TOKEN")
                || key_upper.ends_with("_SECRET")
                || key_upper.ends_with("_API_KEY")
                || key_upper.ends_with("_PASSWORD")
                || key_upper.ends_with("_PRIVATE_KEY");
            let val_trimmed = rhs.trim().trim_matches(|c| matches!(c, '"' | '\'' | '`'));
            if is_secret_key
                && val_trimmed.len() >= 8
                && !val_trimmed.starts_with("[REDACTED")
                && !val_trimmed.starts_with('$')
            {
                final_lines.push(format!("{lhs}{sep}[REDACTED_SECRET]"));
                continue;
            }
        }
        final_lines.push(line.to_string());
    }
    final_lines.join("\n")
}

#[cfg(not(test))]
pub(crate) fn scrub_file_vault_secrets(text: &str) -> String {
    let Ok(vp) = vault_path() else { return text.to_string(); };
    let Ok(map) = read_vault(&vp) else { return text.to_string(); };
    let key = vault_key_path().ok().and_then(|kp| load_or_create_vault_key_at(&kp).ok());
    let mut vals = Vec::new();
    for entry in map.values() {
        if entry.storage != StorageKind::FileVault || entry.value.is_empty() {
            continue;
        }
        if entry.value.starts_with(VAULT_ENC_PREFIX) {
            if let Some(ref k) = key {
                if let Ok(pt) = decrypt_vault_value(k, &entry.value) {
                    vals.push(pt);
                }
            }
        } else {
            vals.push(entry.value.clone());
        }
    }
    if vals.is_empty() { return text.to_string(); }
    let refs: Vec<&str> = vals.iter().map(String::as_str).collect();
    redact_secret_values(text, &refs)
}

#[cfg(test)]
pub(crate) fn scrub_file_vault_secrets(text: &str) -> String {
    text.to_string()
}

#[allow(dead_code)]
pub(crate) fn scrub_json_value(val: &serde_json::Value, secrets: &[&str]) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => serde_json::Value::String(redact_secret_values(s, secrets)),
        serde_json::Value::Array(arr) => serde_json::Value::Array(arr.iter().map(|v| scrub_json_value(v, secrets)).collect()),
        serde_json::Value::Object(map) => serde_json::Value::Object(map.iter().map(|(k, v)| (k.clone(), scrub_json_value(v, secrets))).collect()),
        other => other.clone(),
    }
}

fn detect_keychain_backend() -> Option<&'static str> {
    #[cfg(target_os = "linux")]
    {
        let status = crate::util::no_window(Command::new("secret-tool"))
            .arg("--help")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .ok();
        if status.is_some() {
            return Some("secret-tool");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if Path::new("/usr/bin/security").exists() {
            return Some("macos-keychain");
        }
    }
    None
}

fn keychain_store(name: &str, value: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut child = crate::util::no_window(Command::new("secret-tool"))
            .args([
                "store",
                "--label",
                &format!("KOVA AGENT: {name}"),
                "service",
                KEYCHAIN_SERVICE,
                "name",
                name,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("secret-tool spawn failed: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(value.as_bytes())
                .map_err(|e| format!("secret-tool stdin failed: {e}"))?;
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("secret-tool wait failed: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                name,
                "-w",
                value,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("macOS security failed: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, value, KEYCHAIN_SERVICE);
        Err("OS keychain unavailable; using file-vault".to_string())
    }
}

fn keychain_lookup(name: &str) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let out = crate::util::no_window(Command::new("secret-tool"))
            .args(["lookup", "service", KEYCHAIN_SERVICE, "name", name])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8(out.stdout).ok()?;
        let trimmed = val.trim_end_matches(&['\r', '\n'][..]).to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8(out.stdout).ok()?;
        let trimmed = val.trim_end_matches(&['\r', '\n'][..]).to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, KEYCHAIN_SERVICE);
        None
    }
}

fn keychain_clear(name: &str) {
    #[cfg(target_os = "linux")]
    {
        let _ = crate::util::no_window(Command::new("secret-tool"))
            .args(["clear", "service", KEYCHAIN_SERVICE, "name", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, KEYCHAIN_SERVICE);
    }
}

fn read_file_vault_entry_value(entry: &VaultEntry, key_path: &Path) -> Option<String> {
    if entry.value.is_empty() {
        None
    } else if entry.value.starts_with(VAULT_ENC_PREFIX) {
        let key = load_or_create_vault_key_at(key_path).ok()?;
        decrypt_vault_value(&key, &entry.value).ok()
    } else {
        Some(entry.value.clone())
    }
}

#[cfg(test)]
fn write_file_vault_secret_at(
    vault_path: &Path,
    key_path: &Path,
    name: &str,
    value: &str,
) -> Result<SecretMeta, String> {
    if !valid_secret_name(name) {
        return Err("Invalid secret name (use letters, digits, _, -, .)".to_string());
    }
    if value.is_empty() || value.len() > MAX_SECRET_BYTES {
        return Err("Secret value must be 1-16384 bytes".to_string());
    }
    let mut map = read_vault(vault_path)?;
    if !map.contains_key(name) && map.len() >= MAX_VAULT_ENTRIES {
        return Err("Vault entry limit reached".to_string());
    }
    let ts = now_epoch_ms();
    let stored_value = encrypt_vault_value(&load_or_create_vault_key_at(key_path)?, value)?;
    map.insert(
        name.to_string(),
        VaultEntry {
            value: stored_value,
            updated_at: ts,
            storage: StorageKind::FileVault,
        },
    );
    write_vault(vault_path, &map)?;
    Ok(SecretMeta {
        name: name.to_string(),
        present: true,
        updated_at: ts,
        storage: storage_label(&StorageKind::FileVault),
    })
}

#[cfg(test)]
fn read_file_vault_secret_at(vault_path: &Path, key_path: &Path, name: &str) -> Option<String> {
    if !valid_secret_name(name) {
        return None;
    }
    let map = read_vault(vault_path).ok()?;
    let entry = map.get(name)?;
    read_file_vault_entry_value(entry, key_path)
}

/// Rust-only helper to read a secret value without ever exposing it over Tauri IPC.
pub(crate) fn read_secret_internal(name: &str) -> Option<String> {
    if !valid_secret_name(name) {
        return None;
    }
    let path = vault_path().ok()?;
    let map = read_vault(&path).ok()?;
    let entry = map.get(name)?;
    match entry.storage {
        StorageKind::OsKeychain => keychain_lookup(name),
        StorageKind::FileVault => read_file_vault_entry_value(entry, &vault_key_path().ok()?),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretBackendInfo {
    pub backend: &'static str,
    pub permissions: &'static str,
    pub returns_values_to_renderer: bool,
    pub os_keychain_available: bool,
    pub os_keychain_backend: Option<&'static str>,
    pub os_keychain_planned: bool,
}

#[tauri::command]
pub async fn secrets_backend_info() -> Result<SecretBackendInfo, String> {
    crate::util::run_blocking(|| Ok(secrets_backend_info_blocking())).await
}

fn secrets_backend_info_blocking() -> SecretBackendInfo {
    let kc = detect_keychain_backend();
    SecretBackendInfo {
        backend: if kc.is_some() {
            "os-keychain+file-vault"
        } else {
            "file-vault"
        },
        permissions: "0600 (unix) / user-config-dir",
        returns_values_to_renderer: false,
        os_keychain_available: kc.is_some(),
        os_keychain_backend: kc,
        os_keychain_planned: false,
    }
}

fn list_meta(map: BTreeMap<String, VaultEntry>) -> Vec<SecretMeta> {
    map.into_iter()
        .map(|(name, entry)| SecretMeta {
            name,
            present: match entry.storage {
                StorageKind::OsKeychain => true,
                StorageKind::FileVault => !entry.value.is_empty(),
            },
            updated_at: entry.updated_at,
            storage: storage_label(&entry.storage),
        })
        .collect()
}

pub(crate) fn present_secret_names() -> Result<std::collections::HashSet<String>, String> {
    let map = read_vault(&vault_path()?)?;
    Ok(map
        .into_iter()
        .filter_map(|(name, entry)| {
            let present = match entry.storage {
                StorageKind::OsKeychain => true,
                StorageKind::FileVault => !entry.value.is_empty(),
            };
            if present {
                Some(name)
            } else {
                None
            }
        })
        .collect())
}

/// Lists secret metadata only — raw values are never returned to the renderer.
#[tauri::command]
pub fn secrets_list(lock: State<'_, SecretVaultLock>) -> Result<Vec<SecretMeta>, String> {
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let map = read_vault(&vault_path()?)?;
    Ok(list_meta(map))
}

fn ensure_secret_absent_at(path: &Path, name: &str) -> Result<(), String> {
    if read_vault(path)?.contains_key(name) {
        return Err("Secret already exists; use a new key ID".to_string());
    }
    Ok(())
}

// Caller holds the vault lock across the check and write.
pub(crate) fn write_new_secret_internal(name: &str, value: &str) -> Result<SecretMeta, String> {
    ensure_secret_absent_at(&vault_path()?, name)?;
    write_secret_internal(name, value)
}

pub(crate) fn write_secret_internal(name: &str, value: &str) -> Result<SecretMeta, String> {
    if !valid_secret_name(name) {
        return Err("Invalid secret name (use letters, digits, _, -, .)".to_string());
    }
    if value.is_empty() || value.len() > MAX_SECRET_BYTES {
        return Err("Secret value must be 1-16384 bytes".to_string());
    }
    let path = vault_path()?;
    let mut map = read_vault(&path)?;
    if !map.contains_key(name) && map.len() >= MAX_VAULT_ENTRIES {
        return Err("Vault entry limit reached".to_string());
    }

    let ts = now_epoch_ms();
    // Prefer OS keychain when available; never leave plaintext in vault JSON on success.
    let (storage, stored_value) =
        if detect_keychain_backend().is_some() && keychain_store(name, value).is_ok() {
            (StorageKind::OsKeychain, String::new())
        } else {
            (StorageKind::FileVault, encrypt_vault_value(&load_or_create_vault_key_at(&vault_key_path()?)?, value)?)
        };

    let storage_str = storage_label(&storage);
    map.insert(
        name.to_string(),
        VaultEntry {
            value: stored_value,
            updated_at: ts,
            storage,
        },
    );
    write_vault(&path, &map)?;
    Ok(SecretMeta {
        name: name.to_string(),
        present: true,
        updated_at: ts,
        storage: storage_str,
    })
}

#[tauri::command]
pub async fn secrets_set(app: tauri::AppHandle, name: String, value: String) -> Result<SecretMeta, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || secrets_set_blocking(app.state::<SecretVaultLock>(), name, value)).await
}

fn secrets_set_blocking(
    lock: State<'_, SecretVaultLock>,
    name: String,
    value: String,
) -> Result<SecretMeta, String> {
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    write_secret_internal(&name, &value)
}

#[tauri::command]
pub async fn secrets_delete(app: tauri::AppHandle, name: String) -> Result<bool, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || secrets_delete_blocking(app.state::<SecretVaultLock>(), name)).await
}

fn secrets_delete_blocking(lock: State<'_, SecretVaultLock>, name: String) -> Result<bool, String> {
    if !valid_secret_name(&name) {
        return Err("Invalid secret name".to_string());
    }
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let path = vault_path()?;
    let mut map = read_vault(&path)?;
    let removed = map.remove(&name);
    if let Some(entry) = removed {
        if entry.storage == StorageKind::OsKeychain {
            keychain_clear(&name);
        }
        write_vault(&path, &map)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn scrub_json_value_redacts_nested_secrets() {
        let v = serde_json::json!({"a": "k sk-12345678", "b": ["ok", {"c": "sk-12345678"}], "n": 42});
        let out = scrub_json_value(&v, &["sk-12345678"]);
        assert_eq!(out["a"], "k [REDACTED]");
        assert_eq!(out["b"][0], "ok");
        assert_eq!(out["b"][1]["c"], "[REDACTED]");
        assert_eq!(out["n"], 42);
    }

    #[test]
    fn aead_vault_encrypt_decrypt_roundtrip_legacy_fallback_and_tamper_detection() {
        let key = [7u8; 32];
        let a = encrypt_vault_value(&key, "sk-secret-value").unwrap();
        let b = encrypt_vault_value(&key, "sk-secret-value").unwrap();
        assert!(a.starts_with(VAULT_ENC_PREFIX));
        assert!(!a.contains("sk-secret-value"));
        assert_ne!(a, b);
        assert_eq!(decrypt_vault_value(&key, &a).unwrap(), "sk-secret-value");
        assert_eq!(decrypt_vault_value(&key, "legacy-plain").unwrap(), "legacy-plain");
        assert!(decrypt_vault_value(&[8u8; 32], &a).is_err());
        let mut t = a.clone();
        t.push('A');
        assert!(decrypt_vault_value(&key, &t).is_err());
        assert_eq!(redact_secret_values("x sk-secret-value y", &["sk-secret-value", "ab"]), "x [REDACTED] y");
        let dir = std::env::temp_dir().join(format!("kova-vk-{}", std::process::id()));
        let kp = dir.join(".vault.key");
        let k1 = load_or_create_vault_key_at(&kp).unwrap();
        assert_eq!(k1, load_or_create_vault_key_at(&kp).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scrub_credential_patterns_redacts_tokens_and_preserves_normal_text() {
        let ghp = format!("ghp_{}", "a1B2c3D4e5F6g7H8i9J0");
        assert_eq!(scrub_credential_patterns(&format!("found {ghp} here")), "found [REDACTED_SECRET] here");
        let pat = format!("github_pat_{}", "11ABCDEFG_0123456789xyz");
        assert_eq!(scrub_credential_patterns(&pat), "[REDACTED_SECRET]");
        let oai = format!("sk-proj-{}", "abcdef1234567890abcdef");
        assert_eq!(scrub_credential_patterns(&oai), "[REDACTED_SECRET]");
        let anth = format!("sk-ant-{}", "api03-1234567890abcdef");
        assert_eq!(scrub_credential_patterns(&anth), "[REDACTED_SECRET]");
        let goog = format!("AIza{}", "SyA1234567890abcdefghijk");
        assert_eq!(scrub_credential_patterns(&goog), "[REDACTED_SECRET]");
        let aws = "AKIAIOSFODNN7EXAMPLE";
        assert_eq!(scrub_credential_patterns(aws), "[REDACTED_SECRET]");
        let bearer = format!("Authorization: Bearer {}", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
        assert_eq!(scrub_credential_patterns(&bearer), "Authorization: Bearer [REDACTED_SECRET]");
        assert_eq!(
            scrub_credential_patterns("GITHUB_TOKEN=supersecretvalue123"),
            "GITHUB_TOKEN=[REDACTED_SECRET]"
        );
        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAb3NzaC1...\n-----END OPENSSH PRIVATE KEY-----";
        assert_eq!(scrub_credential_patterns(pem), "[REDACTED_PRIVATE_KEY]");
        assert_eq!(scrub_credential_patterns("src/main.rs:42 commit 06cf5bb7a"), "src/main.rs:42 commit 06cf5bb7a");
        assert_eq!(scrub_credential_patterns("task-12345"), "task-12345");
    }

    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir()
            .join(format!("kova-secrets-test-{tag}-{}-{nanos}", std::process::id()))
            .join("secrets.vault.json")
    }

    #[test]
    fn validates_secret_names() {
        assert!(valid_secret_name("smtp_pass"));
        assert!(valid_secret_name("webhook-1.token"));
        assert!(!valid_secret_name(""));
        assert!(!valid_secret_name("bad name with spaces"));
        assert!(!valid_secret_name("../escape"));
        assert!(!valid_secret_name(&"a".repeat(161)));
        assert!(valid_secret_name(&format!("webhook_{}", "a".repeat(128))));
    }

    #[test]
    fn vault_round_trip_and_unix_mode_0600() {
        let path = temp_vault_path("roundtrip");
        let mut map = BTreeMap::new();
        map.insert(
            "api_key".to_string(),
            VaultEntry {
                value: "super-secret-value".to_string(),
                updated_at: 42,
                storage: StorageKind::FileVault,
            },
        );
        write_vault(&path, &map).expect("write vault");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "vault file must be mode 0600");
        }

        let loaded = read_vault(&path).expect("read vault");
        assert_eq!(loaded.get("api_key").map(|e| e.value.as_str()), Some("super-secret-value"));

        let meta = list_meta(loaded);
        assert_eq!(meta.len(), 1);
        assert!(meta[0].present);
        assert_eq!(meta[0].storage, "file-vault");
        let serialized = serde_json::to_string(&meta).expect("serialize meta");
        assert!(!serialized.contains("super-secret-value"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn new_secret_rejects_existing_or_unreadable_vault() {
        let path = temp_vault_path("new-only");
        assert!(ensure_secret_absent_at(&path, "room_key").is_ok());
        let mut map = BTreeMap::new();
        map.insert("room_key".to_string(), VaultEntry {
            value: "existing".to_string(),
            updated_at: 1,
            storage: StorageKind::FileVault,
        });
        write_vault(&path, &map).unwrap();
        assert!(ensure_secret_absent_at(&path, "room_key").is_err());
        assert!(ensure_secret_absent_at(&path, "other_key").is_ok());
        fs::write(&path, b"invalid json").unwrap();
        assert!(ensure_secret_absent_at(&path, "other_key").is_err());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn aead_file_vault_end_to_end_roundtrip_and_legacy_plaintext() {
        let dir = std::env::temp_dir().join(format!("kova-aead-e2e-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let vp = dir.join("secrets.vault.json");
        let kp = dir.join(".vault.key");

        let meta = write_file_vault_secret_at(&vp, &kp, "openai_test_key", "sk-live-aead-roundtrip-9999")
            .expect("write encrypted secret");
        assert!(meta.present);
        assert_eq!(meta.storage, "file-vault");

        let key_bytes = fs::read(&kp).expect("read vault key");
        assert_eq!(key_bytes.len(), 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let kmode = fs::metadata(&kp).expect("stat key").permissions().mode() & 0o777;
            let vmode = fs::metadata(&vp).expect("stat vault").permissions().mode() & 0o777;
            assert_eq!(kmode, 0o600, "vault key must be mode 0600");
            assert_eq!(vmode, 0o600, "vault file must be mode 0600");
        }

        let raw = fs::read_to_string(&vp).expect("read raw vault");
        assert!(raw.contains(VAULT_ENC_PREFIX), "encrypted entry must carry enc:v1: prefix");
        assert!(!raw.contains("sk-live-aead-roundtrip-9999"), "plaintext must not appear on disk");

        assert_eq!(
            read_file_vault_secret_at(&vp, &kp, "openai_test_key").as_deref(),
            Some("sk-live-aead-roundtrip-9999")
        );

        let mut map = read_vault(&vp).expect("read vault");
        map.insert(
            "legacy_key".to_string(),
            VaultEntry {
                value: "legacy-plain-value".to_string(),
                updated_at: 1,
                storage: StorageKind::FileVault,
            },
        );
        write_vault(&vp, &map).expect("write legacy entry");
        assert_eq!(
            read_file_vault_secret_at(&vp, &kp, "legacy_key").as_deref(),
            Some("legacy-plain-value")
        );

        fs::write(&kp, [9u8; 32]).expect("rotate key to mismatching bytes");
        assert_eq!(read_file_vault_secret_at(&vp, &kp, "openai_test_key"), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn keychain_entry_keeps_no_plaintext_on_disk() {
        let path = temp_vault_path("keychain");
        let mut map = BTreeMap::new();
        map.insert(
            "kc_token".to_string(),
            VaultEntry {
                value: String::new(),
                updated_at: 99,
                storage: StorageKind::OsKeychain,
            },
        );
        write_vault(&path, &map).expect("write vault");
        let raw = fs::read_to_string(&path).expect("read raw");
        assert!(raw.contains("os-keychain"));
        let meta = list_meta(read_vault(&path).expect("read vault"));
        assert!(meta[0].present);
        assert_eq!(meta[0].storage, "os-keychain");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
