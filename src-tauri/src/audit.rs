use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_EXPORT_BYTES: usize = 5 * 1024 * 1024;
const MAX_FIELD_BYTES: usize = 4096;
const TAIL_HASH_READ_BYTES: u64 = 64 * 1024;
static AUDIT_SEQ: AtomicU64 = AtomicU64::new(1);
static RECORD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Default)]
pub struct AuditLock(Mutex<()>);

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn audit_path() -> Result<PathBuf, String> {
    // Optional override for tests, portable runs and isolated QA harnesses.
    if let Some(custom) = std::env::var_os("KOVA_AUDIT_LOG") {
        let path = PathBuf::from(custom);
        if !path.as_os_str().is_empty() {
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                let _ = fs::create_dir_all(parent);
            }
            return Ok(path);
        }
    }
    let base = dirs::data_local_dir()
        .or_else(dirs::home_dir)
        .ok_or_else(|| "Unable to locate data directory".to_string())?;
    let dir = base.join("kova-agent");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir.join("audit.jsonl"))
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub id: String,
    pub timestamp_ms: u64,
    pub category: String,
    pub action: String,
    pub actor: String,
    pub detail: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_hash: Option<String>,
}

const GENESIS_HASH: &str = "genesis";

fn compute_entry_hash(prev_hash: &str, entry: &AuditEntry) -> String {
    let material = format!(
        "{prev_hash}|{}|{}|{}|{}|{}|{}",
        entry.id,
        entry.timestamp_ms,
        entry.category,
        entry.action,
        entry.actor,
        serde_json::to_string(&entry.detail).unwrap_or_default()
    );
    Sha256::digest(material.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn read_tail_string(path: &Path, max_bytes: u64) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("audit open failed: {e}"))?;
    let len = file.metadata().map_err(|e| format!("audit stat failed: {e}"))?.len();
    if len > max_bytes {
        file.seek(SeekFrom::End(-(max_bytes as i64)))
            .map_err(|e| format!("audit seek failed: {e}"))?;
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("audit read failed: {e}"))?;
    Ok(String::from_utf8_lossy(&buf).to_string())
}

fn read_last_entry_hash(path: &Path) -> String {
    let Ok(raw) = read_tail_string(path, TAIL_HASH_READ_BYTES) else {
        return GENESIS_HASH.to_string();
    };
    raw.lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .and_then(|l| serde_json::from_str::<AuditEntry>(l).ok())
        .and_then(|e| e.entry_hash)
        .unwrap_or_else(|| GENESIS_HASH.to_string())
}

fn scrub_audit_detail(val: Value) -> Value {
    match val {
        Value::String(s) => Value::String(crate::secrets::scrub_file_vault_secrets(&s)),
        Value::Array(arr) => Value::Array(arr.into_iter().map(scrub_audit_detail).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(k, v)| (k, scrub_audit_detail(v))).collect()),
        other => other,
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EvidencePack {
    pub schema_version: &'static str,
    pub generated_at_ms: u64,
    pub session_id: Option<String>,
    pub policy: crate::governor::IntentPolicyConfig,
    pub audit_chain: AuditChainVerification,
    pub audit_entries_count: usize,
    pub session_events: Vec<Value>,
    pub pack_sha256: String,
}

pub fn build_evidence_pack(
    session_id: Option<String>,
    policy: crate::governor::IntentPolicyConfig,
    audit_entries: &[AuditEntry],
    session_events: Vec<Value>,
) -> EvidencePack {
    let generated_at_ms = now_epoch_ms();
    let audit_chain = verify_audit_chain(audit_entries);
    let audit_entries_count = audit_entries.len();
    let material = json!({
        "schemaVersion": "kova.evidence.v1",
        "generatedAtMs": generated_at_ms,
        "sessionId": &session_id,
        "policy": &policy,
        "auditChain": &audit_chain,
        "auditEntriesCount": audit_entries_count,
        "sessionEvents": &session_events,
    });
    let pack_sha256: String = Sha256::digest(material.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    EvidencePack {
        schema_version: "kova.evidence.v1",
        generated_at_ms,
        session_id,
        policy,
        audit_chain,
        audit_entries_count,
        session_events,
        pack_sha256,
    }
}

#[tauri::command]
pub fn audit_export_evidence_pack(
    lock: State<'_, AuditLock>,
    store: State<'_, crate::agent_store::AgentStoreState>,
    session_id: Option<String>,
) -> Result<String, String> {
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let path = audit_path()?;
    let entries: Vec<AuditEntry> = if path.exists() {
        let file = File::open(path).map_err(|e| format!("audit open failed: {e}"))?;
        BufReader::new(file)
            .lines()
            .map_while(Result::ok)
            .filter_map(|l| serde_json::from_str::<AuditEntry>(&l).ok())
            .collect()
    } else {
        Vec::new()
    };
    let policy = crate::governor::load_intent_policy_internal();
    let session_events: Vec<Value> = match session_id.as_deref() {
        Some(sid) if !sid.trim().is_empty() => {
            let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
            crate::agent_store::list_events(&conn, sid)?
                .into_iter()
                .filter_map(|ev| serde_json::to_value(ev).ok())
                .collect()
        }
        _ => Vec::new(),
    };
    let pack = build_evidence_pack(session_id, policy, &entries, session_events);
    serde_json::to_string_pretty(&pack).map_err(|e| e.to_string())
}

fn chain_entry(path: &Path, mut entry: AuditEntry) -> AuditEntry {
    let prev = read_last_entry_hash(path);
    entry.entry_hash = Some(compute_entry_hash(&prev, &entry));
    entry.prev_hash = Some(prev);
    entry
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditChainVerification {
    pub valid: bool,
    pub checked: usize,
    pub broken_at: Option<String>,
    pub head_hash: String,
}

pub fn verify_audit_chain(entries: &[AuditEntry]) -> AuditChainVerification {
    let mut expected_prev = GENESIS_HASH.to_string();
    let mut started = false;
    let mut checked = 0usize;
    for e in entries {
        if e.entry_hash.is_none() && !started {
            continue;
        }
        started = true;
        let ok = e.prev_hash.as_deref() == Some(expected_prev.as_str())
            && e.entry_hash.as_deref() == Some(compute_entry_hash(&expected_prev, e).as_str());
        if !ok {
            return AuditChainVerification {
                valid: false,
                checked,
                broken_at: Some(e.id.clone()),
                head_hash: expected_prev,
            };
        }
        checked += 1;
        expected_prev = e.entry_hash.clone().unwrap_or_default();
    }
    if !entries.is_empty() && checked == 0 {
        return AuditChainVerification {
            valid: false,
            checked: 0,
            broken_at: Some("hashes_stripped".to_string()),
            head_hash: expected_prev,
        };
    }
    AuditChainVerification { valid: true, checked, broken_at: None, head_hash: expected_prev }
}

fn read_audit_entries_checked(path: &Path) -> Result<(Vec<AuditEntry>, Option<String>), String> {
    let file = File::open(path).map_err(|e| format!("audit open failed: {e}"))?;
    let mut entries = Vec::new();
    let mut malformed = None;
    for (idx, line_res) in BufReader::new(file).lines().enumerate() {
        let line = line_res.map_err(|e| format!("audit read failed: {e}"))?;
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<AuditEntry>(&line) {
            Ok(entry) => entries.push(entry),
            Err(_) => {
                if malformed.is_none() {
                    malformed = Some(format!("malformed_line:{}", idx + 1));
                }
            }
        }
    }
    Ok((entries, malformed))
}

#[tauri::command]
pub fn audit_verify_chain(lock: State<'_, AuditLock>) -> Result<AuditChainVerification, String> {
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let path = audit_path()?;
    if !path.exists() {
        return Ok(verify_audit_chain(&[]));
    }
    let (entries, malformed) = read_audit_entries_checked(&path)?;
    if let Some(reason) = malformed {
        return Ok(AuditChainVerification {
            valid: false,
            checked: 0,
            broken_at: Some(reason),
            head_hash: GENESIS_HASH.to_string(),
        });
    }
    Ok(verify_audit_chain(&entries))
}

fn truncate_jsonl_tail(raw: &str, max_bytes: usize) -> &str {
    if raw.len() <= max_bytes {
        return raw;
    }
    let min_start = raw.ceil_char_boundary(raw.len() - max_bytes);
    if min_start == 0 || raw.as_bytes()[min_start - 1] == b'\n' {
        return &raw[min_start..];
    }
    match raw[min_start..].find('\n') {
        Some(pos) => &raw[min_start + pos + 1..],
        None => "",
    }
}

fn truncate_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        s.to_string()
    } else {
        s[..s.floor_char_boundary(max_bytes)].to_string()
    }
}

/// Rust-only helper so any backend module can append an audit record.
pub(crate) fn record_event(category: &str, action: &str, actor: &str, detail: Value) {
    let Ok(_rg) = RECORD_LOCK.lock() else { return };
    let Ok(path) = audit_path() else { return };
    let ts = now_epoch_ms();
    let seq = AUDIT_SEQ.fetch_add(1, Ordering::Relaxed);
    let entry = AuditEntry {
        id: format!("aud-{ts}-{seq}"),
        timestamp_ms: ts,
        category: truncate_str(category, 64),
        action: truncate_str(action, 128),
        actor: truncate_str(actor, 64),
        detail: scrub_audit_detail(detail),
        prev_hash: None,
        entry_hash: None,
    };
    let entry = chain_entry(&path, entry);
    let Ok(line) = serde_json::to_string(&entry) else {
        return;
    };
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut f) = opts.open(path) {
        let _ = writeln!(f, "{line}");
    }
}

#[tauri::command]
pub fn audit_append(
    lock: State<'_, AuditLock>,
    category: String,
    action: String,
    actor: Option<String>,
    detail: Option<Value>,
) -> Result<AuditEntry, String> {
    let cat = category.trim();
    let act = action.trim();
    if cat.is_empty() || act.is_empty() {
        return Err("category and action are required".to_string());
    }
    let detail_val = detail.unwrap_or_else(|| json!({}));
    let detail_str = serde_json::to_string(&detail_val).map_err(|e| e.to_string())?;
    if detail_str.len() > MAX_FIELD_BYTES {
        return Err("audit detail exceeds 4 KB limit".to_string());
    }
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let _rg = RECORD_LOCK.lock().map_err(|_| "audit record lock poisoned")?;
    let ts = now_epoch_ms();
    let seq = AUDIT_SEQ.fetch_add(1, Ordering::Relaxed);
    let entry = AuditEntry {
        id: format!("aud-{ts}-{seq}"),
        timestamp_ms: ts,
        category: truncate_str(cat, 64),
        action: truncate_str(act, 128),
        actor: truncate_str(actor.as_deref().unwrap_or("system"), 64),
        detail: scrub_audit_detail(detail_val),
        prev_hash: None,
        entry_hash: None,
    };
    let path = audit_path()?;
    let entry = chain_entry(&path, entry);
    let line = serde_json::to_string(&entry).map_err(|e| e.to_string())?;
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path).map_err(|e| format!("audit open failed: {e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("audit write failed: {e}"))?;
    Ok(entry)
}

#[tauri::command]
pub fn audit_list(
    lock: State<'_, AuditLock>,
    limit: Option<usize>,
    category: Option<String>,
) -> Result<Vec<AuditEntry>, String> {
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let path = audit_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let lim = limit.unwrap_or(100).clamp(1, 5000);
    let filter_cat = category.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());

    let file = File::open(path).map_err(|e| format!("audit open failed: {e}"))?;
    let mut items: Vec<AuditEntry> = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if let Ok(entry) = serde_json::from_str::<AuditEntry>(&line) {
            if let Some(ref cat) = filter_cat {
                if entry.category.to_ascii_lowercase() != *cat {
                    continue;
                }
            }
            items.push(entry);
        }
    }
    items.reverse();
    items.truncate(lim);
    Ok(items)
}

#[tauri::command]
pub fn audit_export(lock: State<'_, AuditLock>) -> Result<String, String> {
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let path = audit_path()?;
    if !path.exists() {
        return Ok(String::new());
    }
    let raw = read_tail_string(&path, (MAX_EXPORT_BYTES as u64) + 1024)?;
    Ok(truncate_jsonl_tail(&raw, MAX_EXPORT_BYTES).to_string())
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AuditStats {
    pub total_events: usize,
    pub earliest_ms: Option<u64>,
    pub latest_ms: Option<u64>,
    pub by_category: BTreeMap<String, usize>,
}

fn summarize_entries(entries: &[AuditEntry]) -> AuditStats {
    let mut by_category: BTreeMap<String, usize> = BTreeMap::new();
    let mut earliest: Option<u64> = None;
    let mut latest: Option<u64> = None;
    for e in entries {
        *by_category.entry(e.category.clone()).or_insert(0) += 1;
        earliest = Some(earliest.map_or(e.timestamp_ms, |m| m.min(e.timestamp_ms)));
        latest = Some(latest.map_or(e.timestamp_ms, |m| m.max(e.timestamp_ms)));
    }
    AuditStats {
        total_events: entries.len(),
        earliest_ms: earliest,
        latest_ms: latest,
        by_category,
    }
}

#[tauri::command]
pub fn audit_stats(lock: State<'_, AuditLock>) -> Result<AuditStats, String> {
    let _g = lock.0.lock().map_err(|_| "audit lock poisoned")?;
    let path = audit_path()?;
    if !path.exists() {
        return Ok(summarize_entries(&[]));
    }
    let file = File::open(path).map_err(|e| format!("audit open failed: {e}"))?;
    let mut entries = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if let Ok(entry) = serde_json::from_str::<AuditEntry>(&line) {
            entries.push(entry);
        }
    }
    Ok(summarize_entries(&entries))
}

#[cfg(test)]
mod tests {
    #[test]
    fn build_evidence_pack_includes_chain_and_sha256() {
        let p = crate::governor::IntentPolicyConfig::default();
        let e1 = build_evidence_pack(Some("s1".into()), p.clone(), &[], vec![json!({"k": 1})]);
        let e2 = build_evidence_pack(Some("s1".into()), p, &[], vec![json!({"k": 2})]);
        assert_eq!(e1.schema_version, "kova.evidence.v1");
        assert!(e1.audit_chain.valid);
        assert_eq!(e1.pack_sha256.len(), 64);
        assert_ne!(e1.pack_sha256, e2.pack_sha256);
    }

    #[test]
    fn audit_hash_chain_verifies_valid_and_detects_tampering() {
        let mk = |id: &str, d: Value| AuditEntry {
            id: id.into(), timestamp_ms: 1, category: "c".into(), action: "a".into(),
            actor: "x".into(), detail: d, prev_hash: None, entry_hash: None,
        };
        let legacy = mk("old", json!({}));
        let mut chain = vec![legacy];
        let mut prev = GENESIS_HASH.to_string();
        for i in 0..3 {
            let mut e = mk(&format!("e{i}"), json!({"n": i}));
            e.entry_hash = Some(compute_entry_hash(&prev, &e));
            e.prev_hash = Some(prev.clone());
            prev = e.entry_hash.clone().unwrap();
            chain.push(e);
        }
        let v = verify_audit_chain(&chain);
        assert!(v.valid && v.checked == 3 && v.head_hash == prev);
        let mut t = chain.clone();
        t[2].detail = json!({"n": 99});
        let v = verify_audit_chain(&t);
        assert!(!v.valid && v.broken_at.as_deref() == Some("e1"));
        let mut t2 = chain.clone();
        t2[3].prev_hash = Some("bogus".into());
        assert!(!verify_audit_chain(&t2).valid);
    }

    use super::*;
    use std::time::Instant;

    #[test]
    fn summarize_entries_counts_categories_and_bounds() {
        let entries = vec![
            AuditEntry {
                id: "1".into(),
                timestamp_ms: 100,
                category: "harness".into(),
                action: "lease_claim".into(),
                actor: "a".into(),
                detail: json!({}),
                prev_hash: None,
                entry_hash: None,
            },
            AuditEntry {
                id: "2".into(),
                timestamp_ms: 250,
                category: "harness".into(),
                action: "handoff".into(),
                actor: "a".into(),
                detail: json!({}),
                prev_hash: None,
                entry_hash: None,
            },
            AuditEntry {
                id: "3".into(),
                timestamp_ms: 175,
                category: "runner".into(),
                action: "start".into(),
                actor: "b".into(),
                detail: json!({}),
                prev_hash: None,
                entry_hash: None,
            },
        ];
        let stats = summarize_entries(&entries);
        assert_eq!(stats.total_events, 3);
        assert_eq!(stats.earliest_ms, Some(100));
        assert_eq!(stats.latest_ms, Some(250));
        assert_eq!(stats.by_category.get("harness"), Some(&2));
        assert_eq!(stats.by_category.get("runner"), Some(&1));
    }

    #[test]
    fn truncate_str_respects_utf8_boundaries() {
        let s = "hello 🚀 world";
        let t = truncate_str(s, 8);
        assert!(t.len() <= 8);
        assert!(s.starts_with(&t));
    }

    #[test]
    fn truncate_jsonl_tail_no_truncation_preserves_first_record() {
        let raw = "{\"a\":1}\n{\"b\":2}\n";
        let out = truncate_jsonl_tail(raw, raw.len());
        assert_eq!(out, raw);
        let out_larger = truncate_jsonl_tail(raw, 1024);
        assert_eq!(out_larger, raw);
    }

    #[test]
    fn truncate_jsonl_tail_exact_boundary_keeps_record() {
        let r1 = "{\"a\":1}\n"; // 8 bytes
        let r2 = "{\"b\":2}\n"; // 8 bytes
        let r3 = "{\"c\":3}\n"; // 8 bytes
        let raw = format!("{r1}{r2}{r3}"); // 24 bytes
        // max_bytes = 16 => min_start = 8 (exact start of r2); r2 must NOT be dropped.
        let out = truncate_jsonl_tail(&raw, r2.len() + r3.len());
        assert_eq!(out, format!("{r2}{r3}"));
        for line in out.lines() {
            serde_json::from_str::<Value>(line).expect("valid JSONL line");
        }
    }

    #[test]
    fn truncate_jsonl_tail_mid_record_skips_to_next_line() {
        let r1 = "{\"a\":111}\n"; // 10 bytes
        let r2 = "{\"b\":222}\n"; // 10 bytes
        let r3 = "{\"c\":333}\n"; // 10 bytes
        let raw = format!("{r1}{r2}{r3}"); // 30 bytes
        // max_bytes = 24 => min_start = 6 (inside r1); must skip r1 and return r2 + r3.
        let out = truncate_jsonl_tail(&raw, 24);
        assert_eq!(out, format!("{r2}{r3}"));
        assert!(out.len() <= 24);
        for line in out.lines() {
            serde_json::from_str::<Value>(line).expect("valid JSONL line");
        }
    }

    #[test]
    fn truncate_jsonl_tail_lands_on_newline_byte() {
        let r1 = "{\"a\":1}\n"; // 8 bytes (newline at index 7)
        let r2 = "{\"b\":2}\n"; // 8 bytes
        let raw = format!("{r1}{r2}"); // 16 bytes
        // max_bytes = 9 => min_start = 7 (the '\n' at the end of r1).
        let out = truncate_jsonl_tail(&raw, 9);
        assert_eq!(out, r2);
        assert!(out.len() <= 9);
        serde_json::from_str::<Value>(out.trim()).expect("valid JSONL line");
    }

    #[test]
    fn truncate_jsonl_tail_utf8_valid() {
        let r1 = "{\"x\":\"🚀\"}\n"; // multi-byte 4-byte emoji
        let r2 = "{\"y\":\"café\"}\n"; // multi-byte 2-byte char
        let r3 = "{\"z\":1}\n";
        let raw = format!("{r1}{r2}{r3}");
        // Try cutting right inside the 4-byte emoji and inside 'é'.
        for max_bytes in 1..raw.len() {
            let out = truncate_jsonl_tail(&raw, max_bytes);
            assert!(out.len() <= max_bytes, "exceeded limit at max_bytes={max_bytes}");
            for line in out.lines() {
                serde_json::from_str::<Value>(line)
                    .unwrap_or_else(|e| panic!("invalid JSON at max_bytes={max_bytes}: {line:?}: {e}"));
            }
        }
        // Cutting strictly inside r1/r2 yields r3 cleanly.
        assert_eq!(truncate_jsonl_tail(&raw, r3.len() + 2), r3);
    }

    #[test]
    fn truncate_jsonl_tail_single_long_record_returns_empty() {
        let raw = "{\"huge\":\"aaaaaaaaaaaaaaaa\"}\n";
        let out = truncate_jsonl_tail(raw, 5);
        assert_eq!(out, "");
    }

    #[test]
    fn truncate_jsonl_tail_50mb_single_line_no_panic() {
        // Build a single ~50 MB JSONL record (no trailing newline) plus normal records
        let normal = r#"{"category":"test","action":"record","actor":"user","detail":{}}"#;
        let normal_line = format!("{normal}\n");

        let huge_part = "x".repeat(50_000_000);
        let single_line = format!("{{\"huge\":\"{huge_part}\"}}");

        let full = format!("{single_line}{normal_line}{normal_line}");

        let start = Instant::now();
        let out = truncate_jsonl_tail(&full, MAX_EXPORT_BYTES);
        let dur = start.elapsed();

        assert!(
            out.len() <= MAX_EXPORT_BYTES,
            "truncated output {} bytes exceeds 5 MB cap",
            out.len()
        );

        // Every emitted line must be valid JSONL
        for line in out.lines() {
            serde_json::from_str::<serde_json::Value>(line)
                .unwrap_or_else(|e| panic!("invalid JSONL line in output: {line:?}: {e}"));
        }

        eprintln!("50MB truncation duration: {dur:?}");
        assert!(dur.as_secs() < 5, "truncation took {dur:?}, expected < 5s");
    }

    #[test]
    fn audit_export_5mb_cap_respected_with_50mb_input() {
        // Build a 50MB single-line record plus normal records
        let normal = r#"{"category":"test","action":"record","actor":"user","detail":{}}"#;
        let normal_line = format!("{}\n", normal);

        let huge_part = "x".repeat(50_000_000);
        let single_line = format!("{{\"huge\":\"{}\"}}", huge_part);

        let full = format!("{}\n{}\n{}", single_line, normal_line, normal_line);

        // Call audit_export through the truncate_jsonl_tail logic
        let start = Instant::now();
        let out = truncate_jsonl_tail(&full, MAX_EXPORT_BYTES);
        let dur = start.elapsed();

        // Output must respect the 5 MB cap
        assert!(
            out.len() <= MAX_EXPORT_BYTES,
            "output {} bytes exceeds 5 MB cap ({})",
            out.len(),
            MAX_EXPORT_BYTES
        );

        // All lines in output must be valid JSONL (skip empty separator lines)
        assert!(!out.starts_with('\n'), "export must not start with a newline");
        for line in out.lines() {
            if line.is_empty() {
                continue;
            }
            let _: serde_json::Value = serde_json::from_str(line).unwrap_or_else(|e| {
                panic!("invalid JSONL line in export output: {line:?}: {e}")
            });
        }

        eprintln!("audit_export 50MB test duration: {:?}", dur);
        eprintln!("export head: {:?}", &out[..out.len().min(80)]);
        assert!(
            dur.as_secs() < 5,
            "truncation took {:?}, expected < 5s",
            dur
        );
    }
}
