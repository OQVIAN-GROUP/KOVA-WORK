//! Encrypted cross-device session & memory sync bundle.
//!
//! Exports workspace sessions (including hash-chained `agent_events`) and
//! secret-scrubbed `agent_memories` into a portable Encrypt-then-MAC JSON
//! envelope using only existing workspace dependencies (`sha2`, `getrandom`,
//! `base64`). Raw Secret Vault credentials are NEVER exported.
//!
//! Crypto scheme (`kova-sync-v1`):
//! - Key derivation: PBKDF2-HMAC-SHA256 (`100_000` rounds, 16-byte CSPRNG salt)
//!   deriving a 32-byte encryption key and 32-byte MAC key.
//! - Stream cipher: SHA-256-CTR (`SHA256(enc_key || nonce || counter_be_u32)`).
//! - Authentication: HMAC-SHA256 over `b"kova-sync-v1" || salt || nonce || ct`,
//!   verified in constant time BEFORE decryption.

use crate::agent_store::{
    append_event, get_session, list_events, list_memories, list_sessions, save_memory,
    verify_session_chain, AgentStoreState, MemoryEntry, SessionEvent, SessionSummary,
};
use crate::util::{atomic_write_bytes, now_epoch_ms};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

const SYNC_VERSION: u32 = 1;
const SYNC_DOMAIN: &[u8] = b"kova-sync-v1";
const KDF_NAME: &str = "pbkdf2-hmac-sha256";
const KDF_ITERATIONS: u32 = 100_000;
const MIN_PASSPHRASE_LEN: usize = 8;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncBundleEnvelope {
    pub version: u32,
    pub kdf: String,
    pub iterations: u32,
    pub salt_b64: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
    pub mac_b64: String,
    pub workspace_id: String,
    pub exported_at_ms: u64,
    pub session_count: usize,
    pub memory_count: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncImportSummary {
    pub workspace_id: String,
    pub sessions_imported: usize,
    pub sessions_skipped: usize,
    pub memories_imported: usize,
    pub memories_skipped: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct SyncSessionRecord {
    summary: SessionSummary,
    events: Vec<SessionEvent>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct SyncPayload {
    workspace_id: String,
    sessions: Vec<SyncSessionRecord>,
    memories: Vec<MemoryEntry>,
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k_block = [0u8; BLOCK];
    if key.len() > BLOCK {
        let digest = Sha256::digest(key);
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32, block_index: u32) -> [u8; 32] {
    let mut salt_idx = Vec::with_capacity(salt.len() + 4);
    salt_idx.extend_from_slice(salt);
    salt_idx.extend_from_slice(&block_index.to_be_bytes());
    let mut u = hmac_sha256(password, &salt_idx);
    let mut t = u;
    for _ in 1..iterations {
        u = hmac_sha256(password, &u);
        for i in 0..32 {
            t[i] ^= u[i];
        }
    }
    t
}

fn derive_keys(passphrase: &str, salt: &[u8], iterations: u32) -> ([u8; 32], [u8; 32]) {
    let enc_key = pbkdf2_hmac_sha256(passphrase.as_bytes(), salt, iterations, 1);
    let mac_key = pbkdf2_hmac_sha256(passphrase.as_bytes(), salt, iterations, 2);
    (enc_key, mac_key)
}

fn xor_sha256_ctr(enc_key: &[u8; 32], nonce: &[u8], input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut counter: u32 = 0;
    for chunk in input.chunks(32) {
        let mut h = Sha256::new();
        h.update(enc_key);
        h.update(nonce);
        h.update(counter.to_be_bytes());
        let keystream = h.finalize();
        for (b, k) in chunk.iter().zip(keystream.iter()) {
            out.push(b ^ k);
        }
        counter = counter.wrapping_add(1);
    }
    out
}

fn compute_mac(mac_key: &[u8; 32], salt: &[u8], nonce: &[u8], ciphertext: &[u8]) -> [u8; 32] {
    let mut buf = Vec::with_capacity(SYNC_DOMAIN.len() + salt.len() + nonce.len() + ciphertext.len());
    buf.extend_from_slice(SYNC_DOMAIN);
    buf.extend_from_slice(salt);
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(ciphertext);
    hmac_sha256(mac_key, &buf)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Exports workspace sessions and secret-scrubbed memories into an encrypted
/// `SyncBundleEnvelope`. Never reads or exports Secret Vault entries.
pub fn export_sync_bundle(
    conn: &Connection,
    workspace_id: &str,
    passphrase: &str,
) -> Result<SyncBundleEnvelope, String> {
    export_sync_bundle_with_iterations(conn, workspace_id, passphrase, KDF_ITERATIONS)
}

fn export_sync_bundle_with_iterations(
    conn: &Connection,
    workspace_id: &str,
    passphrase: &str,
    iterations: u32,
) -> Result<SyncBundleEnvelope, String> {
    if passphrase.chars().count() < MIN_PASSPHRASE_LEN {
        return Err(format!(
            "Sync passphrase must be at least {MIN_PASSPHRASE_LEN} characters"
        ));
    }
    let summaries = list_sessions(conn, workspace_id)?;
    let mut sessions = Vec::with_capacity(summaries.len());
    for summary in summaries {
        let verification = verify_session_chain(conn, &summary.id)?;
        if !verification.ok {
            return Err(format!(
                "Cannot export tampered session '{}' (broken at seq {:?})",
                summary.id, verification.broken_at_seq
            ));
        }
        let events = list_events(conn, &summary.id)?;
        sessions.push(SyncSessionRecord { summary, events });
    }
    let memories = list_memories(conn, workspace_id, 200)?;
    let session_count = sessions.len();
    let memory_count = memories.len();

    let payload = SyncPayload {
        workspace_id: workspace_id.to_string(),
        sessions,
        memories,
    };
    let plaintext = serde_json::to_vec(&payload)
        .map_err(|e| format!("Failed serializing sync payload: {e}"))?;

    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 16];
    getrandom::getrandom(&mut salt).map_err(|e| format!("CSPRNG salt failed: {e}"))?;
    getrandom::getrandom(&mut nonce).map_err(|e| format!("CSPRNG nonce failed: {e}"))?;

    let (enc_key, mac_key) = derive_keys(passphrase, &salt, iterations);
    let ciphertext = xor_sha256_ctr(&enc_key, &nonce, &plaintext);
    let mac = compute_mac(&mac_key, &salt, &nonce, &ciphertext);

    Ok(SyncBundleEnvelope {
        version: SYNC_VERSION,
        kdf: KDF_NAME.to_string(),
        iterations,
        salt_b64: BASE64_STD.encode(salt),
        nonce_b64: BASE64_STD.encode(nonce),
        ciphertext_b64: BASE64_STD.encode(&ciphertext),
        mac_b64: BASE64_STD.encode(mac),
        workspace_id: workspace_id.to_string(),
        exported_at_ms: now_epoch_ms(),
        session_count,
        memory_count,
    })
}

/// Verifies HMAC-SHA256 in constant time, decrypts the bundle, and performs an
/// idempotent merge into the local SQLite store.
pub fn import_sync_bundle(
    conn: &Connection,
    envelope: &SyncBundleEnvelope,
    passphrase: &str,
) -> Result<SyncImportSummary, String> {
    if envelope.version != SYNC_VERSION {
        return Err(format!("Unsupported sync bundle version {}", envelope.version));
    }
    if envelope.kdf != KDF_NAME {
        return Err(format!("Unsupported sync bundle KDF '{}'", envelope.kdf));
    }
    if envelope.iterations < 10_000 || envelope.iterations > 1_000_000 {
        return Err("Invalid sync bundle KDF iteration count".into());
    }
    let salt = BASE64_STD
        .decode(&envelope.salt_b64)
        .map_err(|_| "Invalid base64 salt".to_string())?;
    let nonce = BASE64_STD
        .decode(&envelope.nonce_b64)
        .map_err(|_| "Invalid base64 nonce".to_string())?;
    let ciphertext = BASE64_STD
        .decode(&envelope.ciphertext_b64)
        .map_err(|_| "Invalid base64 ciphertext".to_string())?;
    let provided_mac = BASE64_STD
        .decode(&envelope.mac_b64)
        .map_err(|_| "Invalid base64 MAC".to_string())?;

    let (enc_key, mac_key) = derive_keys(passphrase, &salt, envelope.iterations);
    let expected_mac = compute_mac(&mac_key, &salt, &nonce, &ciphertext);
    if !constant_time_eq(&expected_mac, &provided_mac) {
        return Err("Sync bundle authentication failed (wrong passphrase or tampered file)".into());
    }

    let plaintext = xor_sha256_ctr(&enc_key, &nonce, &ciphertext);
    let payload: SyncPayload = serde_json::from_slice(&plaintext)
        .map_err(|e| format!("Failed decoding decrypted sync payload: {e}"))?;

    let mut sessions_imported = 0usize;
    let mut sessions_skipped = 0usize;
    for rec in payload.sessions {
        if get_session(conn, &rec.summary.id).is_ok() {
            sessions_skipped += 1;
            continue;
        }
        let s = &rec.summary;
        conn.execute(
            "INSERT INTO agent_sessions (id, workspace_id, title, repo_cwd, provider_id, model, head_seq, forked_from_session_id, forked_from_seq, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10)",
            params![
                s.id,
                s.workspace_id,
                s.title,
                s.repo_cwd,
                s.provider_id,
                s.model,
                s.forked_from_session_id,
                s.forked_from_seq,
                s.created_at_ms,
                s.updated_at_ms
            ],
        )
        .map_err(|e| format!("Failed inserting synced session: {e}"))?;
        for ev in rec.events {
            let _ = append_event(conn, &s.id, &ev.event_type, &ev.payload_json)?;
        }
        sessions_imported += 1;
    }

    let mut memories_imported = 0usize;
    let mut memories_skipped = 0usize;
    for mem in payload.memories {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_memories WHERE workspace_id = ?1 AND title = ?2 AND content = ?3",
                params![mem.workspace_id, mem.title, mem.content],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if exists > 0 {
            memories_skipped += 1;
            continue;
        }
        let _ = save_memory(
            conn,
            &mem.workspace_id,
            &mem.title,
            &mem.content,
            Some(&mem.scope_tag),
            Some(mem.salience),
        )?;
        memories_imported += 1;
    }

    Ok(SyncImportSummary {
        workspace_id: payload.workspace_id,
        sessions_imported,
        sessions_skipped,
        memories_imported,
        memories_skipped,
    })
}

#[tauri::command]
pub fn engine_sync_export_bundle(
    store: tauri::State<'_, AgentStoreState>,
    workspace_id: String,
    passphrase: String,
    output_path: String,
) -> Result<SyncBundleEnvelope, String> {
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    let envelope = export_sync_bundle(&conn, &workspace_id, &passphrase)?;
    let bytes = serde_json::to_vec_pretty(&envelope)
        .map_err(|e| format!("Failed serializing envelope: {e}"))?;
    atomic_write_bytes(Path::new(&output_path), &bytes)?;
    Ok(envelope)
}

#[tauri::command]
pub fn engine_sync_import_bundle(
    store: tauri::State<'_, AgentStoreState>,
    input_path: String,
    passphrase: String,
) -> Result<SyncImportSummary, String> {
    let raw = std::fs::read_to_string(Path::new(&input_path))
        .map_err(|e| format!("Failed reading sync bundle: {e}"))?;
    let envelope: SyncBundleEnvelope =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid sync bundle JSON: {e}"))?;
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    import_sync_bundle(&conn, &envelope, &passphrase)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_store::create_session;

    #[test]
    fn sync_bundle_round_trip_encrypts_imports_and_is_idempotent() {
        let src = AgentStoreState::open_in_memory().unwrap();
        {
            let conn = src.0.lock().unwrap();
            let s = create_session(&conn, "ws-sync", "Device A session", ".", "openai-api", "gpt-4o").unwrap();
            append_event(&conn, &s.id, "user_prompt", r#"{"prompt":"sync me"}"#).unwrap();
            save_memory(
                &conn,
                "ws-sync",
                "Architecture note",
                "Keep sync bundles encrypted with HMAC-SHA256.",
                Some("arch"),
                Some(2.0),
            )
            .unwrap();
        }
        let env = {
            let conn = src.0.lock().unwrap();
            export_sync_bundle_with_iterations(&conn, "ws-sync", "correct horse battery staple", 10_000).unwrap()
        };
        assert_eq!(env.session_count, 1);
        assert_eq!(env.memory_count, 1);
        assert!(!env.ciphertext_b64.contains("sync me"));

        let dst = AgentStoreState::open_in_memory().unwrap();
        let conn = dst.0.lock().unwrap();
        let first = import_sync_bundle(&conn, &env, "correct horse battery staple").unwrap();
        assert_eq!(first.sessions_imported, 1);
        assert_eq!(first.sessions_skipped, 0);
        assert_eq!(first.memories_imported, 1);
        assert_eq!(first.memories_skipped, 0);

        let second = import_sync_bundle(&conn, &env, "correct horse battery staple").unwrap();
        assert_eq!(second.sessions_imported, 0);
        assert_eq!(second.sessions_skipped, 1);
        assert_eq!(second.memories_imported, 0);
        assert_eq!(second.memories_skipped, 1);
    }

    #[test]
    fn sync_bundle_rejects_wrong_passphrase_and_tampered_ciphertext() {
        let src = AgentStoreState::open_in_memory().unwrap();
        let conn = src.0.lock().unwrap();
        save_memory(&conn, "ws-sec", "Secretless note", "Safe content", None, None).unwrap();
        let mut env = export_sync_bundle_with_iterations(&conn, "ws-sec", "strong-passphrase", 10_000).unwrap();

        let dst = AgentStoreState::open_in_memory().unwrap();
        let dconn = dst.0.lock().unwrap();
        assert!(import_sync_bundle(&dconn, &env, "wrong-passphrase").is_err());

        let mut ct = BASE64_STD.decode(&env.ciphertext_b64).unwrap();
        ct[0] ^= 0xff;
        env.ciphertext_b64 = BASE64_STD.encode(ct);
        assert!(import_sync_bundle(&dconn, &env, "strong-passphrase").is_err());
    }

    #[test]
    fn sync_bundle_rejects_short_passphrase() {
        let src = AgentStoreState::open_in_memory().unwrap();
        let conn = src.0.lock().unwrap();
        assert!(export_sync_bundle(&conn, "ws-short", "12345").is_err());
    }
}
