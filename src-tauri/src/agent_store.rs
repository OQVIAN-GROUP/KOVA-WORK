//! Event-Sourced Hash-Chained Session Store & FTS5 Progressive Memory Engine.
//!
//! Combines:
//! - DSH-class append-only event sourcing with SHA-256 hash chaining, native
//!   session branching/forking (`fork_session`), revert (`revert_session`), and
//!   tamper verification (`verify_session_chain`).
//! - Hermes-class cross-session memory backed by bundled SQLite FTS5 (zero
//!   external Python/Chroma dependency) with workspace isolation, secret
//!   redaction before write, and byte-capped progressive disclosure recall.

use crate::extensions::looks_like_raw_secret;
use crate::util::now_epoch_ms;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::State;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

const MAX_MEMORY_TITLE: usize = 120;
const MAX_MEMORY_CONTENT: usize = 64 * 1024;
const MAX_SCOPE_TAG: usize = 64;
const MAX_SESSIONS_LIST: usize = 1000;
const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

const SCHEMA_SQL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runner_retries (
    task_id TEXT PRIMARY KEY,
    attempt INTEGER NOT NULL DEFAULT 0,
    used_turns INTEGER NOT NULL DEFAULT 0,
    used_minutes REAL NOT NULL DEFAULT 0,
    used_cost_usd REAL NOT NULL DEFAULT 0,
    next_at_ms INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS agent_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    repo_cwd TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    head_seq INTEGER NOT NULL DEFAULT 0,
    forked_from_session_id TEXT,
    forked_from_seq INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_ws
    ON agent_sessions(workspace_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS agent_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    parent_seq INTEGER,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_memories (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    scope_tag TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    salience REAL NOT NULL DEFAULT 1.0,
    access_count INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memories_ws
    ON agent_memories(workspace_id, updated_at_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(
    id UNINDEXED,
    workspace_id UNINDEXED,
    scope_tag,
    title,
    content
);

CREATE TABLE IF NOT EXISTS agent_memory_vectors (
    memory_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT 'local-ngram-128',
    dims INTEGER NOT NULL,
    vector BLOB NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    FOREIGN KEY (memory_id) REFERENCES agent_memories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_memory_vectors_ws
    ON agent_memory_vectors(workspace_id);

CREATE VIRTUAL TABLE IF NOT EXISTS agent_events_fts USING fts5(
    session_id UNINDEXED,
    seq UNINDEXED,
    event_type UNINDEXED,
    payload_text
);

CREATE TRIGGER IF NOT EXISTS agent_events_ai AFTER INSERT ON agent_events BEGIN
    INSERT INTO agent_events_fts(rowid, session_id, seq, event_type, payload_text)
    VALUES (new.rowid, new.session_id, new.seq, new.event_type, new.payload_json);
END;

CREATE TRIGGER IF NOT EXISTS agent_events_ad AFTER DELETE ON agent_events BEGIN
    DELETE FROM agent_events_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS agent_events_au AFTER UPDATE ON agent_events BEGIN
    DELETE FROM agent_events_fts WHERE rowid = old.rowid;
    INSERT INTO agent_events_fts(rowid, session_id, seq, event_type, payload_text)
    VALUES (new.rowid, new.session_id, new.seq, new.event_type, new.payload_json);
END;
";

const BACKFILL_EVENTS_FTS_SQL: &str = "
INSERT INTO agent_events_fts(rowid, session_id, seq, event_type, payload_text)
SELECT rowid, session_id, seq, event_type, payload_json
FROM agent_events
WHERE rowid NOT IN (SELECT rowid FROM agent_events_fts);
";

fn sanitize_events_fts5_query(raw: &str) -> String {
    raw.split_whitespace()
        .filter_map(|tok| {
            let clean: String = tok
                .chars()
                .filter(|c| c.is_alphanumeric() || matches!(*c, '_' | '-'))
                .collect();
            if clean.is_empty() {
                None
            } else {
                Some(format!("\"{clean}\"*"))
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

#[derive(Clone)]
pub struct AgentStoreState(pub Arc<Mutex<Connection>>);

impl AgentStoreState {
    pub fn init() -> Result<Self, String> {
        let base = dirs::data_local_dir()
            .or_else(dirs::config_dir)
            .ok_or_else(|| "Unable to locate local data directory".to_string())?;
        let dir = base.join("kova-agent");
        fs::create_dir_all(&dir).map_err(|e| format!("Failed creating data dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        Self::open(&dir.join("agent_engine.sqlite"))
    }

    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = Connection::open(path)
            .map_err(|e| format!("Failed opening agent_engine.sqlite: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("Failed initializing agent store schema: {e}"))?;
        let _ = conn.execute_batch(BACKFILL_EVENTS_FTS_SQL);
        let _ = backfill_memory_vectors(&conn);
        Ok(Self(Arc::new(Mutex::new(conn))))
    }

    /// Open an in-memory store (schema only, no persistence). Used by the ACP
    /// server for ephemeral sessions and by unit tests.
    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory()
            .map_err(|e| format!("Failed opening in-memory sqlite: {e}"))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("Failed initializing in-memory schema: {e}"))?;
        let _ = conn.execute_batch(BACKFILL_EVENTS_FTS_SQL);
        let _ = backfill_memory_vectors(&conn);
        Ok(Self(Arc::new(Mutex::new(conn))))
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub repo_cwd: String,
    pub provider_id: String,
    pub model: String,
    pub head_seq: i64,
    pub forked_from_session_id: Option<String>,
    pub forked_from_seq: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEvent {
    pub session_id: String,
    pub seq: i64,
    pub parent_seq: Option<i64>,
    pub event_type: String,
    pub payload_json: String,
    pub prev_hash: String,
    pub entry_hash: String,
    pub created_at_ms: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChainVerification {
    pub session_id: String,
    pub ok: bool,
    pub checked: usize,
    pub broken_at_seq: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub workspace_id: String,
    pub scope_tag: String,
    pub title: String,
    pub content: String,
    pub salience: f64,
    pub access_count: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchExcerpt {
    pub session_id: String,
    pub title: String,
    pub updated_at: i64,
    pub event_type: String,
    pub snippet: String,
}

fn build_match_snippet(text: &str, needle_lower: &str, max_chars: usize) -> String {
    let lower = text.to_lowercase();
    let Some(byte_pos) = lower.find(needle_lower) else {
        return text.chars().take(max_chars).collect();
    };
    let char_pos = text[..byte_pos].chars().count();
    let total_chars = text.chars().count();
    let half = max_chars / 2;
    let start = char_pos.saturating_sub(half);
    let end = (start + max_chars).min(total_chars);
    let mut snippet: String = text.chars().skip(start).take(end - start).collect();
    if start > 0 {
        snippet = format!("…{}", snippet.chars().skip(1).collect::<String>());
    }
    if end < total_chars && !snippet.is_empty() {
        let keep = snippet.chars().count().saturating_sub(1);
        snippet = format!("{}…", snippet.chars().take(keep).collect::<String>());
    }
    snippet.chars().take(max_chars).collect()
}

pub fn search_session_excerpts(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<SessionSearchExcerpt>, String> {
    let ws = validate_ws(workspace_id)?;
    let q = query.trim();
    if q.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let needle_lower = q.to_lowercase();
    let cap = limit.min(200) as i64;
    let fts_query = sanitize_events_fts5_query(q);
    if !fts_query.is_empty() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT s.id, s.title, s.updated_at_ms, f.event_type,
                    snippet(agent_events_fts, 3, '', '', '…', 32)
             FROM agent_events_fts f
             JOIN agent_sessions s ON s.id = f.session_id
             WHERE s.workspace_id = ?1
               AND agent_events_fts MATCH ?2
             ORDER BY bm25(agent_events_fts), s.updated_at_ms DESC
             LIMIT ?3",
        ) {
            if let Ok(rows) = stmt.query_map(params![ws, fts_query, cap], |r| {
                Ok(SessionSearchExcerpt {
                    session_id: r.get(0)?,
                    title: r.get(1)?,
                    updated_at: r.get(2)?,
                    event_type: r.get(3)?,
                    snippet: r.get(4)?,
                })
            }) {
                let mut fts_out = Vec::new();
                for item in rows.flatten() {
                    fts_out.push(item);
                }
                if !fts_out.is_empty() {
                    return Ok(fts_out);
                }
            }
        }
    }
    let pattern = format!("%{}%", needle_lower);
    let mut stmt = conn
        .prepare(
            "SELECT s.id, s.title, s.updated_at_ms, e.event_type, e.payload_json
             FROM agent_events e
             JOIN agent_sessions s ON s.id = e.session_id
             WHERE s.workspace_id = ?1
               AND (LOWER(e.payload_json) LIKE ?2 OR LOWER(s.title) LIKE ?2)
             ORDER BY s.updated_at_ms DESC, e.seq DESC
             LIMIT ?3",
        )
        .map_err(|e| format!("Prepare excerpt search failed: {e}"))?;
    let rows = stmt
        .query_map(params![ws, pattern, cap], |r| {
            let session_id: String = r.get(0)?;
            let title: String = r.get(1)?;
            let updated_at: i64 = r.get(2)?;
            let event_type: String = r.get(3)?;
            let payload_json: String = r.get(4)?;
            let source = if payload_json.to_lowercase().contains(&needle_lower) {
                payload_json
            } else {
                title.clone()
            };
            let snippet = build_match_snippet(&source, &needle_lower, 280);
            Ok(SessionSearchExcerpt {
                session_id,
                title,
                updated_at,
                event_type,
                snippet,
            })
        })
        .map_err(|e| format!("Query excerpt search failed: {e}"))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode failed: {e}"))?);
    }
    Ok(out)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct DeleteResult {
    pub removed: bool,
}

fn next_id(prefix: &str) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{}-{seq}", now_epoch_ms())
}

fn validate_ws(raw: &str) -> Result<String, String> {
    let ws = raw.trim();
    if ws.is_empty()
        || ws.len() > 64
        || !ws
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("Invalid workspace ID".into());
    }
    Ok(ws.to_string())
}

fn compute_entry_hash(
    session_id: &str,
    seq: i64,
    parent_seq: Option<i64>,
    event_type: &str,
    payload_json: &str,
    prev_hash: &str,
) -> String {
    let mut hasher = Sha256::new();
    let parent_str = parent_seq.map(|n| n.to_string()).unwrap_or_default();
    hasher.update(
        format!("{session_id}|{seq}|{parent_str}|{event_type}|{payload_json}|{prev_hash}")
            .as_bytes(),
    );
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn sanitize_fts_query(raw: &str) -> Option<String> {
    let terms: Vec<String> = raw
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(str::trim)
        .filter(|t| t.len() >= 2 && t.len() <= 48)
        .take(12)
        .map(|t| format!("\"{}\"*", t.to_ascii_lowercase()))
        .collect();
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" OR "))
    }
}

fn scrub_memory_text(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let safe = if looks_like_raw_secret(trimmed) {
        "[REDACTED — secret-like text removed before persisting]".to_string()
    } else {
        crate::secrets::scrub_credential_patterns(trimmed)
    };
    safe.chars().take(max_chars).collect()
}

fn sanitize_scope_tag(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(MAX_SCOPE_TAG)
        .collect();
    if clean.is_empty() {
        "general".to_string()
    } else {
        clean
    }
}

pub fn create_session(
    conn: &Connection,
    workspace_id: &str,
    title: &str,
    repo_cwd: &str,
    provider_id: &str,
    model: &str,
) -> Result<SessionSummary, String> {
    let ws = validate_ws(workspace_id)?;
    let id = next_id("esess");
    let now = now_epoch_ms() as i64;
    let clean_title: String = title.trim().chars().take(120).collect();
    let clean_title = if clean_title.is_empty() {
        "New session".to_string()
    } else {
        clean_title
    };
    conn.execute(
        "INSERT INTO agent_sessions (id, workspace_id, title, repo_cwd, provider_id, model, head_seq, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)",
        params![id, ws, clean_title, repo_cwd, provider_id, model, now],
    )
    .map_err(|e| format!("Failed creating session: {e}"))?;
    get_session(conn, &id)
}

pub fn get_session(conn: &Connection, session_id: &str) -> Result<SessionSummary, String> {
    conn.query_row(
        "SELECT id, workspace_id, title, repo_cwd, provider_id, model, head_seq,
                forked_from_session_id, forked_from_seq, created_at_ms, updated_at_ms
         FROM agent_sessions WHERE id = ?1",
        params![session_id],
        |r| {
            Ok(SessionSummary {
                id: r.get(0)?,
                workspace_id: r.get(1)?,
                title: r.get(2)?,
                repo_cwd: r.get(3)?,
                provider_id: r.get(4)?,
                model: r.get(5)?,
                head_seq: r.get(6)?,
                forked_from_session_id: r.get(7)?,
                forked_from_seq: r.get(8)?,
                created_at_ms: r.get(9)?,
                updated_at_ms: r.get(10)?,
            })
        },
    )
    .map_err(|e| format!("Session not found ({session_id}): {e}"))
}

pub fn append_event(
    conn: &Connection,
    session_id: &str,
    event_type: &str,
    payload_json: &str,
) -> Result<SessionEvent, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed starting transaction: {e}"))?;
    let event = append_event_in_transaction(&tx, session_id, event_type, payload_json)?;
    tx.commit()
        .map_err(|e| format!("Failed committing event transaction: {e}"))?;

    Ok(event)
}

pub(crate) fn append_event_in_transaction(
    tx: &Transaction<'_>,
    session_id: &str,
    event_type: &str,
    payload_json: &str,
) -> Result<SessionEvent, String> {
    let last: Option<(i64, String)> = tx
        .query_row(
            "SELECT seq, entry_hash FROM agent_events WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("Failed reading tail event: {e}"))?;

    let (parent_seq, prev_hash) = match last {
        Some((s, h)) => (Some(s), h),
        None => (None, GENESIS_HASH.to_string()),
    };
    let seq = parent_seq.unwrap_or(0) + 1;
    let entry_hash =
        compute_entry_hash(session_id, seq, parent_seq, event_type, payload_json, &prev_hash);
    let now = now_epoch_ms() as i64;

    tx.execute(
        "INSERT INTO agent_events (session_id, seq, parent_seq, event_type, payload_json, prev_hash, entry_hash, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![session_id, seq, parent_seq, event_type, payload_json, prev_hash, entry_hash, now],
    )
    .map_err(|e| format!("Failed appending event: {e}"))?;
    tx.execute(
        "UPDATE agent_sessions SET head_seq = ?1, updated_at_ms = ?2 WHERE id = ?3",
        params![seq, now, session_id],
    )
    .map_err(|e| format!("Failed updating session head: {e}"))?;

    Ok(SessionEvent {
        session_id: session_id.to_string(),
        seq,
        parent_seq,
        event_type: event_type.to_string(),
        payload_json: payload_json.to_string(),
        prev_hash,
        entry_hash,
        created_at_ms: now,
    })
}

pub fn list_sessions(conn: &Connection, workspace_id: &str) -> Result<Vec<SessionSummary>, String> {
    let ws = validate_ws(workspace_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, workspace_id, title, repo_cwd, provider_id, model, head_seq,
                    forked_from_session_id, forked_from_seq, created_at_ms, updated_at_ms
             FROM agent_sessions WHERE workspace_id = ?1 ORDER BY updated_at_ms DESC LIMIT ?2",
        )
        .map_err(|e| format!("Prepare failed: {e}"))?;
    let rows = stmt
        .query_map(params![ws, MAX_SESSIONS_LIST as i64], |r| {
            Ok(SessionSummary {
                id: r.get(0)?,
                workspace_id: r.get(1)?,
                title: r.get(2)?,
                repo_cwd: r.get(3)?,
                provider_id: r.get(4)?,
                model: r.get(5)?,
                head_seq: r.get(6)?,
                forked_from_session_id: r.get(7)?,
                forked_from_seq: r.get(8)?,
                created_at_ms: r.get(9)?,
                updated_at_ms: r.get(10)?,
            })
        })
        .map_err(|e| format!("Query failed: {e}"))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode failed: {e}"))?);
    }
    Ok(out)
}

pub fn rename_session(
    conn: &Connection,
    session_id: &str,
    title: &str,
) -> Result<SessionSummary, String> {
    let clean: String = title
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    if clean.is_empty() {
        return Err("Session title cannot be empty".into());
    }
    let now = now_epoch_ms() as i64;
    let changed = conn
        .execute(
            "UPDATE agent_sessions SET title = ?1, updated_at_ms = ?2 WHERE id = ?3",
            params![clean, now, session_id],
        )
        .map_err(|e| format!("Update failed: {e}"))?;
    if changed == 0 {
        return Err(format!("Unknown session: {session_id}"));
    }
    get_session(conn, session_id)
}

pub fn delete_session(conn: &Connection, session_id: &str) -> Result<bool, String> {
    conn.execute(
        "DELETE FROM agent_events WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|e| format!("Delete events failed: {e}"))?;
    let changed = conn
        .execute(
            "DELETE FROM agent_sessions WHERE id = ?1",
            params![session_id],
        )
        .map_err(|e| format!("Delete session failed: {e}"))?;
    Ok(changed > 0)
}

pub fn search_sessions(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<SessionSummary>, String> {
    let ws = validate_ws(workspace_id)?;
    let q = query.trim();
    if q.is_empty() {
        return list_sessions(conn, &ws);
    }
    let pattern = format!("%{}%", q.to_lowercase());
    let cap = limit.clamp(1, 50) as i64;
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT s.id, s.workspace_id, s.title, s.repo_cwd, s.provider_id, s.model,
                    s.head_seq, s.forked_from_session_id, s.forked_from_seq,
                    s.created_at_ms, s.updated_at_ms
             FROM agent_sessions s
             LEFT JOIN agent_events e ON e.session_id = s.id
             WHERE s.workspace_id = ?1
               AND (LOWER(s.title) LIKE ?2 OR LOWER(e.payload_json) LIKE ?2)
             ORDER BY s.updated_at_ms DESC
             LIMIT ?3",
        )
        .map_err(|e| format!("Prepare failed: {e}"))?;
    let rows = stmt
        .query_map(params![ws, pattern, cap], |r| {
            Ok(SessionSummary {
                id: r.get(0)?,
                workspace_id: r.get(1)?,
                title: r.get(2)?,
                repo_cwd: r.get(3)?,
                provider_id: r.get(4)?,
                model: r.get(5)?,
                head_seq: r.get(6)?,
                forked_from_session_id: r.get(7)?,
                forked_from_seq: r.get(8)?,
                created_at_ms: r.get(9)?,
                updated_at_ms: r.get(10)?,
            })
        })
        .map_err(|e| format!("Query failed: {e}"))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode failed: {e}"))?);
    }
    Ok(out)
}

pub fn session_stats(conn: &Connection, session_id: &str) -> Result<serde_json::Value, String> {
    let sess = get_session(conn, session_id)?;
    let events = list_events(conn, session_id)?;
    let mut user_turns = 0usize;
    let mut assistant_turns = 0usize;
    let mut tool_calls = 0usize;
    let mut failed_tool_calls = 0usize;
    for ev in &events {
        match ev.event_type.as_str() {
            "user_prompt" | "user_steer" => user_turns += 1,
            "assistant_message" => assistant_turns += 1,
            "tool_result" => {
                tool_calls += 1;
                if serde_json::from_str::<serde_json::Value>(&ev.payload_json)
                    .ok()
                    .and_then(|v| v.get("ok").and_then(|b| b.as_bool()))
                    == Some(false)
                {
                    failed_tool_calls += 1;
                }
            }
            _ => {}
        }
    }
    let chain_valid = verify_session_chain(conn, session_id)
        .map(|r| r.ok)
        .unwrap_or(false);
    Ok(serde_json::json!({
        "sessionId": sess.id,
        "title": sess.title,
        "totalEvents": events.len(),
        "userTurns": user_turns,
        "assistantTurns": assistant_turns,
        "toolCalls": tool_calls,
        "failedToolCalls": failed_tool_calls,
        "chainValid": chain_valid,
    }))
}

pub fn list_memories(
    conn: &Connection,
    workspace_id: &str,
    limit: usize,
) -> Result<Vec<MemoryEntry>, String> {
    let ws = validate_ws(workspace_id)?;
    let cap = limit.clamp(1, 200) as i64;
    let mut stmt = conn
        .prepare(
            "SELECT id, workspace_id, scope_tag, title, content, salience, access_count, created_at_ms, updated_at_ms
             FROM agent_memories
             WHERE workspace_id = ?1
             ORDER BY updated_at_ms DESC
             LIMIT ?2",
        )
        .map_err(|e| format!("Prepare failed: {e}"))?;
    let rows = stmt
        .query_map(params![ws, cap], |r| {
            Ok(MemoryEntry {
                id: r.get(0)?,
                workspace_id: r.get(1)?,
                scope_tag: r.get(2)?,
                title: r.get(3)?,
                content: r.get(4)?,
                salience: r.get(5)?,
                access_count: r.get(6)?,
                created_at_ms: r.get(7)?,
                updated_at_ms: r.get(8)?,
            })
        })
        .map_err(|e| format!("Query failed: {e}"))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode failed: {e}"))?);
    }
    Ok(out)
}

pub fn list_events(conn: &Connection, session_id: &str) -> Result<Vec<SessionEvent>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT session_id, seq, parent_seq, event_type, payload_json, prev_hash, entry_hash, created_at_ms
             FROM agent_events WHERE session_id = ?1 ORDER BY seq ASC",
        )
        .map_err(|e| format!("Prepare failed: {e}"))?;
    let rows = stmt
        .query_map(params![session_id], |r| {
            Ok(SessionEvent {
                session_id: r.get(0)?,
                seq: r.get(1)?,
                parent_seq: r.get(2)?,
                event_type: r.get(3)?,
                payload_json: r.get(4)?,
                prev_hash: r.get(5)?,
                entry_hash: r.get(6)?,
                created_at_ms: r.get(7)?,
            })
        })
        .map_err(|e| format!("Query failed: {e}"))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode failed: {e}"))?);
    }
    Ok(out)
}

pub fn verify_session_chain(
    conn: &Connection,
    session_id: &str,
) -> Result<ChainVerification, String> {
    let events = list_events(conn, session_id)?;
    let mut expected_prev = GENESIS_HASH.to_string();
    let mut expected_parent: Option<i64> = None;

    for (expected_seq, ev) in (1i64..).zip(&events) {
        let recomputed = compute_entry_hash(
            &ev.session_id,
            ev.seq,
            ev.parent_seq,
            &ev.event_type,
            &ev.payload_json,
            &ev.prev_hash,
        );
        if ev.seq != expected_seq
            || ev.parent_seq != expected_parent
            || ev.prev_hash != expected_prev
            || ev.entry_hash != recomputed
        {
            return Ok(ChainVerification {
                session_id: session_id.to_string(),
                ok: false,
                checked: events.len(),
                broken_at_seq: Some(ev.seq),
            });
        }
        expected_prev = ev.entry_hash.clone();
        expected_parent = Some(ev.seq);
    }

    Ok(ChainVerification {
        session_id: session_id.to_string(),
        ok: true,
        checked: events.len(),
        broken_at_seq: None,
    })
}

pub fn fork_session(
    conn: &Connection,
    source_id: &str,
    at_seq: i64,
    new_title: Option<&str>,
) -> Result<SessionSummary, String> {
    let src = get_session(conn, source_id)?;
    let cut = at_seq.clamp(0, src.head_seq);
    let events = list_events(conn, source_id)?;
    let id = next_id("esess");
    let now = now_epoch_ms() as i64;
    let title = new_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect::<String>())
        .unwrap_or_else(|| format!("Fork: {}", src.title));

    conn.execute(
        "INSERT INTO agent_sessions (id, workspace_id, title, repo_cwd, provider_id, model, head_seq, forked_from_session_id, forked_from_seq, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?9)",
        params![
            id,
            src.workspace_id,
            title,
            src.repo_cwd,
            src.provider_id,
            src.model,
            src.id,
            cut,
            now
        ],
    )
    .map_err(|e| format!("Failed creating forked session: {e}"))?;

    for ev in events.into_iter().filter(|e| e.seq <= cut) {
        append_event(conn, &id, &ev.event_type, &ev.payload_json)?;
    }
    get_session(conn, &id)
}

pub fn revert_session(
    conn: &Connection,
    session_id: &str,
    to_seq: i64,
) -> Result<SessionSummary, String> {
    let session = get_session(conn, session_id)?;
    let target = to_seq.clamp(0, session.head_seq);
    conn.execute(
        "DELETE FROM agent_events WHERE session_id = ?1 AND seq > ?2",
        params![session_id, target],
    )
    .map_err(|e| format!("Failed reverting events: {e}"))?;
    let now = now_epoch_ms() as i64;
    conn.execute(
        "UPDATE agent_sessions SET head_seq = ?1, updated_at_ms = ?2 WHERE id = ?3",
        params![target, now, session_id],
    )
    .map_err(|e| format!("Failed updating session head: {e}"))?;
    get_session(conn, session_id)
}

pub fn save_memory(
    conn: &Connection,
    workspace_id: &str,
    title: &str,
    content: &str,
    scope_tag: Option<&str>,
    salience: Option<f64>,
) -> Result<MemoryEntry, String> {
    let ws = validate_ws(workspace_id)?;
    let clean_title = scrub_memory_text(title, MAX_MEMORY_TITLE);
    let clean_content = scrub_memory_text(content, MAX_MEMORY_CONTENT);
    if clean_title.is_empty() || clean_content.is_empty() {
        return Err("Memory title and content cannot be empty".into());
    }
    let tag = sanitize_scope_tag(scope_tag.unwrap_or("general"));
    let sal = salience.unwrap_or(1.0).clamp(0.1, 10.0);
    let id = next_id("mem");
    let now = now_epoch_ms() as i64;

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed starting transaction: {e}"))?;
    tx.execute(
        "INSERT INTO agent_memories (id, workspace_id, scope_tag, title, content, salience, access_count, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)",
        params![id, ws, tag, clean_title, clean_content, sal, now],
    )
    .map_err(|e| format!("Failed saving memory: {e}"))?;
    tx.execute(
        "INSERT INTO agent_memories_fts (id, workspace_id, scope_tag, title, content)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, ws, tag, clean_title, clean_content],
    )
    .map_err(|e| format!("Failed indexing memory in FTS5: {e}"))?;
    upsert_memory_vector(&tx, &id, &ws, &tag, &clean_title, &clean_content, now)?;
    tx.commit()
        .map_err(|e| format!("Failed committing memory transaction: {e}"))?;

    Ok(MemoryEntry {
        id,
        workspace_id: ws,
        scope_tag: tag,
        title: clean_title,
        content: clean_content,
        salience: sal,
        access_count: 0,
        created_at_ms: now,
        updated_at_ms: now,
    })
}

const LOCAL_EMBED_DIMS: usize = 128;
const LOCAL_EMBED_MODEL: &str = "local-ngram-128";
const HYBRID_SEMANTIC_FLOOR: f32 = 0.14;
const HYBRID_RRF_K: f64 = 60.0;
const HYBRID_MAX_VECTOR_SCAN: i64 = 2000;

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn add_hashed_feature(vec: &mut [f32], feature: &str, weight: f32) {
    let h = fnv1a_64(feature.as_bytes());
    let idx = (h as usize) % vec.len();
    let sign = if (h >> 63) == 0 { 1.0 } else { -1.0 };
    vec[idx] += sign * weight;
}

/// Pure-Rust, zero-API-key 128-dim signed-hash projection over tokens, stems,
/// word bigrams, and character 3/4-grams, L2-normalized for cosine similarity.
pub fn compute_local_embedding(text: &str) -> Vec<f32> {
    let mut vec = vec![0.0f32; LOCAL_EMBED_DIMS];
    let lower = text.to_lowercase();
    let tokens: Vec<String> = lower
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|t| t.len() >= 2)
        .map(ToString::to_string)
        .collect();
    if tokens.is_empty() {
        return vec;
    }
    for tok in &tokens {
        add_hashed_feature(&mut vec, &format!("w:{tok}"), 2.0);
        if tok.chars().count() >= 5 {
            let stem: String = tok.chars().take(4).collect();
            add_hashed_feature(&mut vec, &format!("s:{stem}"), 1.5);
        }
        let chars: Vec<char> = tok.chars().collect();
        for n in [3usize, 4usize] {
            if chars.len() >= n {
                for w in chars.windows(n) {
                    let gram: String = w.iter().collect();
                    add_hashed_feature(&mut vec, &format!("g{n}:{gram}"), 1.0);
                }
            }
        }
    }
    for pair in tokens.windows(2) {
        add_hashed_feature(&mut vec, &format!("b:{}_{}", pair[0], pair[1]), 1.5);
    }
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        for v in &mut vec {
            *v /= norm;
        }
    }
    vec
}

pub fn encode_vector(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

pub fn decode_vector(bytes: &[u8]) -> Vec<f32> {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| f32::from_le_bytes(*c))
        .collect()
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom == 0.0 {
        0.0
    } else {
        dot / denom
    }
}

fn upsert_memory_vector(
    conn: &Connection,
    id: &str,
    workspace_id: &str,
    scope_tag: &str,
    title: &str,
    content: &str,
    now: i64,
) -> Result<(), String> {
    let combined = format!("{scope_tag} {title}\n{content}");
    let vec = compute_local_embedding(&combined);
    let blob = encode_vector(&vec);
    conn.execute(
        "INSERT INTO agent_memory_vectors (memory_id, workspace_id, model, dims, vector, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(memory_id) DO UPDATE SET
            workspace_id = excluded.workspace_id,
            model = excluded.model,
            dims = excluded.dims,
            vector = excluded.vector,
            updated_at_ms = excluded.updated_at_ms",
        params![id, workspace_id, LOCAL_EMBED_MODEL, vec.len() as i64, blob, now],
    )
    .map_err(|e| format!("Failed indexing memory vector: {e}"))?;
    Ok(())
}

/// Pluggable hook allowing external embedding providers to store vectors in the
/// same `agent_memory_vectors` table used by hybrid recall.
pub fn store_memory_embedding(
    conn: &Connection,
    workspace_id: &str,
    memory_id: &str,
    model: &str,
    vector: &[f32],
) -> Result<(), String> {
    let ws = validate_ws(workspace_id)?;
    if vector.is_empty() {
        return Err("Embedding vector cannot be empty".into());
    }
    let now = now_epoch_ms() as i64;
    let blob = encode_vector(vector);
    conn.execute(
        "INSERT INTO agent_memory_vectors (memory_id, workspace_id, model, dims, vector, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(memory_id) DO UPDATE SET
            workspace_id = excluded.workspace_id,
            model = excluded.model,
            dims = excluded.dims,
            vector = excluded.vector,
            updated_at_ms = excluded.updated_at_ms",
        params![memory_id, ws, model, vector.len() as i64, blob, now],
    )
    .map_err(|e| format!("Failed storing memory embedding: {e}"))?;
    Ok(())
}

fn backfill_memory_vectors(conn: &Connection) -> Result<usize, String> {
    let mut stmt = conn
        .prepare(
            "SELECT m.id, m.workspace_id, m.scope_tag, m.title, m.content, m.updated_at_ms
             FROM agent_memories m
             WHERE NOT EXISTS (
                 SELECT 1 FROM agent_memory_vectors v WHERE v.memory_id = m.id
             )",
        )
        .map_err(|e| format!("Failed preparing memory vector backfill: {e}"))?;
    let rows: Vec<(String, String, String, String, String, i64)> = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })
        .map_err(|e| format!("Failed querying memory backfill: {e}"))?
        .filter_map(Result::ok)
        .collect();
    let count = rows.len();
    for (id, ws, tag, title, content, ts) in rows {
        let _ = upsert_memory_vector(conn, &id, &ws, &tag, &title, &content, ts);
    }
    Ok(count)
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScoredMemoryEntry {
    pub entry: MemoryEntry,
    pub fts_rank: Option<usize>,
    pub semantic_score: f32,
    pub fused_score: f64,
}

/// Zero-key hybrid recall fusing SQLite FTS5 BM25 with local semantic vector
/// cosine similarity using Reciprocal Rank Fusion (`k = 60`).
pub fn search_memories_hybrid(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<ScoredMemoryEntry>, String> {
    let ws = validate_ws(workspace_id)?;
    let cap = limit.clamp(1, 50);

    if query.trim().is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT id, workspace_id, scope_tag, title, content,
                        salience, access_count, created_at_ms, updated_at_ms
                 FROM agent_memories WHERE workspace_id = ?1
                 ORDER BY salience DESC, updated_at_ms DESC LIMIT ?2",
            )
            .map_err(|e| format!("Memory list prepare failed: {e}"))?;
        let rows = stmt
            .query_map(params![ws, cap as i64], |r| {
                Ok(MemoryEntry {
                    id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    scope_tag: r.get(2)?,
                    title: r.get(3)?,
                    content: r.get(4)?,
                    salience: r.get(5)?,
                    access_count: r.get(6)?,
                    created_at_ms: r.get(7)?,
                    updated_at_ms: r.get(8)?,
                })
            })
            .map_err(|e| format!("Memory list failed: {e}"))?;
        let mut out = Vec::new();
        for item in rows {
            let entry = item.map_err(|e| format!("Row decode failed: {e}"))?;
            let score = entry.salience.clamp(0.1, 10.0) * 0.0005;
            out.push(ScoredMemoryEntry {
                entry,
                fts_rank: None,
                semantic_score: 0.0,
                fused_score: score,
            });
        }
        return Ok(out);
    }

    let candidate_cap = (cap * 3).max(20) as i64;
    let mut entries: std::collections::HashMap<String, MemoryEntry> = std::collections::HashMap::new();
    let mut fts_ranks: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    if let Some(fts_q) = sanitize_fts_query(query) {
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.workspace_id, m.scope_tag, m.title, m.content,
                        m.salience, m.access_count, m.created_at_ms, m.updated_at_ms
                 FROM agent_memories_fts f
                 JOIN agent_memories m ON m.id = f.id
                 WHERE agent_memories_fts MATCH ?1 AND m.workspace_id = ?2
                 ORDER BY (bm25(agent_memories_fts) - m.salience * 0.5) ASC, m.updated_at_ms DESC
                 LIMIT ?3",
            )
            .map_err(|e| format!("FTS query prepare failed: {e}"))?;
        let rows = stmt
            .query_map(params![fts_q, ws, candidate_cap], |r| {
                Ok(MemoryEntry {
                    id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    scope_tag: r.get(2)?,
                    title: r.get(3)?,
                    content: r.get(4)?,
                    salience: r.get(5)?,
                    access_count: r.get(6)?,
                    created_at_ms: r.get(7)?,
                    updated_at_ms: r.get(8)?,
                })
            })
            .map_err(|e| format!("FTS query failed: {e}"))?;
        for (rank, item) in rows.enumerate() {
            let entry = item.map_err(|e| format!("Row decode failed: {e}"))?;
            fts_ranks.insert(entry.id.clone(), rank);
            entries.insert(entry.id.clone(), entry);
        }
    }

    let q_vec = compute_local_embedding(query);
    let mut sem_hits: Vec<(String, f32)> = Vec::new();
    if q_vec.iter().any(|v| *v != 0.0) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT memory_id, vector
             FROM agent_memory_vectors
             WHERE workspace_id = ?1 AND dims = ?2
             ORDER BY updated_at_ms DESC
             LIMIT ?3",
        ) {
            if let Ok(rows) = stmt.query_map(
                params![ws, q_vec.len() as i64, HYBRID_MAX_VECTOR_SCAN],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
            ) {
                for (id, blob) in rows.flatten() {
                    let vec = decode_vector(&blob);
                    let sim = cosine_similarity(&q_vec, &vec);
                    if sim >= HYBRID_SEMANTIC_FLOOR {
                        sem_hits.push((id, sim));
                    }
                }
            }
        }
    }
    sem_hits.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    sem_hits.truncate(candidate_cap as usize);

    let mut sem_ranks: std::collections::HashMap<String, (usize, f32)> =
        std::collections::HashMap::new();
    for (rank, (id, sim)) in sem_hits.into_iter().enumerate() {
        sem_ranks.insert(id.clone(), (rank, sim));
        if !entries.contains_key(&id) {
            if let Ok(entry) = conn.query_row(
                "SELECT id, workspace_id, scope_tag, title, content,
                        salience, access_count, created_at_ms, updated_at_ms
                 FROM agent_memories WHERE id = ?1 AND workspace_id = ?2",
                params![id, ws],
                |r| {
                    Ok(MemoryEntry {
                        id: r.get(0)?,
                        workspace_id: r.get(1)?,
                        scope_tag: r.get(2)?,
                        title: r.get(3)?,
                        content: r.get(4)?,
                        salience: r.get(5)?,
                        access_count: r.get(6)?,
                        created_at_ms: r.get(7)?,
                        updated_at_ms: r.get(8)?,
                    })
                },
            ) {
                entries.insert(entry.id.clone(), entry);
            }
        }
    }

    let mut scored: Vec<ScoredMemoryEntry> = entries
        .into_values()
        .map(|entry| {
            let fts_rank = fts_ranks.get(&entry.id).copied();
            let (sem_rank, sem_score) = sem_ranks
                .get(&entry.id)
                .map(|(r, s)| (Some(*r), *s))
                .unwrap_or((None, 0.0));
            let rrf_fts = fts_rank
                .map(|r| 1.0 / (HYBRID_RRF_K + r as f64))
                .unwrap_or(0.0);
            let rrf_sem = sem_rank
                .map(|r| 0.85 / (HYBRID_RRF_K + r as f64))
                .unwrap_or(0.0);
            let salience_bonus = entry.salience.clamp(0.1, 10.0) * 0.0005;
            ScoredMemoryEntry {
                entry,
                fts_rank,
                semantic_score: sem_score,
                fused_score: rrf_fts + rrf_sem + salience_bonus,
            }
        })
        .collect();

    scored.sort_by(|a, b| {
        b.fused_score
            .partial_cmp(&a.fused_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.entry.updated_at_ms.cmp(&a.entry.updated_at_ms))
    });
    scored.truncate(cap);
    Ok(scored)
}

pub fn search_memories(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<MemoryEntry>, String> {
    let ws = validate_ws(workspace_id)?;
    let results: Vec<MemoryEntry> = search_memories_hybrid(conn, &ws, query, limit)?
        .into_iter()
        .map(|s| s.entry)
        .collect();
    for entry in &results {
        let _ = conn.execute(
            "UPDATE agent_memories SET access_count = access_count + 1 WHERE id = ?1 AND workspace_id = ?2",
            params![entry.id, ws],
        );
    }
    Ok(results)
}

pub fn delete_memory(conn: &Connection, workspace_id: &str, id: &str) -> Result<bool, String> {
    let ws = validate_ws(workspace_id)?;
    let changed = conn
        .execute(
            "DELETE FROM agent_memories WHERE id = ?1 AND workspace_id = ?2",
            params![id, ws],
        )
        .map_err(|e| format!("Failed deleting memory: {e}"))?;
    if changed > 0 {
        let _ = conn.execute(
            "DELETE FROM agent_memories_fts WHERE id = ?1 AND workspace_id = ?2",
            params![id, ws],
        );
        let _ = conn.execute(
            "DELETE FROM agent_memory_vectors WHERE memory_id = ?1 AND workspace_id = ?2",
            params![id, ws],
        );
    }
    Ok(changed > 0)
}

pub fn update_memory(
    conn: &Connection,
    workspace_id: &str,
    id: &str,
    title: Option<&str>,
    content: Option<&str>,
    scope_tag: Option<&str>,
    salience: Option<f64>,
) -> Result<MemoryEntry, String> {
    let ws = validate_ws(workspace_id)?;
    let existing: MemoryEntry = conn
        .query_row(
            "SELECT id, workspace_id, scope_tag, title, content, salience, access_count, created_at_ms, updated_at_ms
             FROM agent_memories WHERE id = ?1 AND workspace_id = ?2",
            params![id, ws],
            |r| {
                Ok(MemoryEntry {
                    id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    scope_tag: r.get(2)?,
                    title: r.get(3)?,
                    content: r.get(4)?,
                    salience: r.get(5)?,
                    access_count: r.get(6)?,
                    created_at_ms: r.get(7)?,
                    updated_at_ms: r.get(8)?,
                })
            },
        )
        .map_err(|_| "Memory not found".to_string())?;

    let new_title = match title {
        Some(t) => {
            let clean = scrub_memory_text(t, MAX_MEMORY_TITLE);
            if clean.is_empty() {
                return Err("Memory title cannot be empty".into());
            }
            clean
        }
        None => existing.title,
    };
    let new_content = match content {
        Some(c) => {
            let clean = scrub_memory_text(c, MAX_MEMORY_CONTENT);
            if clean.is_empty() {
                return Err("Memory content cannot be empty".into());
            }
            clean
        }
        None => existing.content,
    };
    let new_tag = match scope_tag {
        Some(s) if !s.trim().is_empty() => sanitize_scope_tag(s),
        _ => existing.scope_tag,
    };
    let new_salience = salience
        .filter(|value| value.is_finite())
        .map(|value| value.clamp(0.1, 10.0))
        .unwrap_or(existing.salience);
    let now = now_epoch_ms() as i64;

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed starting transaction: {e}"))?;
    tx.execute(
        "UPDATE agent_memories
         SET title = ?1, content = ?2, scope_tag = ?3, salience = ?4, updated_at_ms = ?5
         WHERE id = ?6 AND workspace_id = ?7",
        params![new_title, new_content, new_tag, new_salience, now, id, ws],
    )
    .map_err(|e| format!("Failed updating memory: {e}"))?;

    tx.execute(
        "DELETE FROM agent_memories_fts WHERE id = ?1 AND workspace_id = ?2",
        params![id, ws],
    )
    .map_err(|e| format!("Failed removing old FTS5 entry: {e}"))?;
    tx.execute(
        "INSERT INTO agent_memories_fts (id, workspace_id, scope_tag, title, content)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, ws, new_tag, new_title, new_content],
    )
    .map_err(|e| format!("Failed re-indexing memory in FTS5: {e}"))?;
    upsert_memory_vector(&tx, id, &ws, &new_tag, &new_title, &new_content, now)?;
    tx.commit()
        .map_err(|e| format!("Failed committing memory update transaction: {e}"))?;

    Ok(MemoryEntry {
        id: existing.id,
        workspace_id: existing.workspace_id,
        scope_tag: new_tag,
        title: new_title,
        content: new_content,
        salience: new_salience,
        access_count: existing.access_count,
        created_at_ms: existing.created_at_ms,
        updated_at_ms: now,
    })
}

pub fn clear_memories(conn: &Connection, workspace_id: &str) -> Result<usize, String> {
    let ws = validate_ws(workspace_id)?;
    let deleted = conn
        .execute(
            "DELETE FROM agent_memories WHERE workspace_id = ?1",
            params![ws],
        )
        .map_err(|e| format!("Failed clearing memories: {e}"))?;
    let _ = conn.execute(
        "DELETE FROM agent_memories_fts WHERE workspace_id = ?1",
        params![ws],
    );
    let _ = conn.execute(
        "DELETE FROM agent_memory_vectors WHERE workspace_id = ?1",
        params![ws],
    );
    Ok(deleted)
}

/// Level-0 progressive disclosure recall formatted for system prompt injection.
pub fn recall_memories_context(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
    max_items: usize,
    max_bytes: usize,
) -> Option<String> {
    let hits = search_memories(conn, workspace_id, query, max_items).ok()?;
    if hits.is_empty() || max_bytes == 0 {
        return None;
    }
    let mut lines = vec!["[Recalled workspace memory]".to_string()];
    for m in hits {
        let snippet: String = m.content.chars().take(180).collect();
        lines.push(format!("- [{}] {}: {}", m.scope_tag, m.title, snippet));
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

// Keep unused import check clean across platforms
#[allow(dead_code)]
fn _keep_path(_: PathBuf) {}

// ---------------------------------------------------------------------------
// Tauri IPC commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn engine_session_list(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
) -> Result<Vec<SessionSummary>, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    list_sessions(&conn, &workspace_id)
}

#[tauri::command]
pub fn engine_session_events(
    store: State<'_, AgentStoreState>,
    session_id: String,
) -> Result<Vec<SessionEvent>, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    list_events(&conn, &session_id)
}

#[tauri::command]
pub fn engine_session_verify(
    store: State<'_, AgentStoreState>,
    session_id: String,
) -> Result<ChainVerification, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    verify_session_chain(&conn, &session_id)
}

#[tauri::command]
pub fn engine_session_fork(
    store: State<'_, AgentStoreState>,
    session_id: String,
    at_seq: i64,
    title: Option<String>,
) -> Result<SessionSummary, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    fork_session(&conn, &session_id, at_seq, title.as_deref())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InterruptedRun {
    pub session_id: String,
    pub workspace_id: String,
    pub title: String,
    pub repo_cwd: String,
    pub provider_id: String,
    pub model: String,
    pub last_prompt: String,
    pub head_seq: i64,
    pub tool_calls_completed: usize,
    pub updated_at_ms: i64,
}

pub fn list_interrupted_runs(
    conn: &Connection,
    workspace_id: &str,
    limit: usize,
) -> Result<Vec<InterruptedRun>, String> {
    let sessions = list_sessions(conn, workspace_id)?;
    let max_check = limit.clamp(1, 20);
    let mut out = Vec::new();
    for s in sessions {
        if out.len() >= max_check {
            break;
        }
        let events = list_events(conn, &s.id)?;
        let mut latest_prompt_seq = 0i64;
        let mut latest_prompt = String::new();
        let mut latest_terminal_seq = 0i64;
        for ev in &events {
            match ev.event_type.as_str() {
                "user_prompt" => {
                    latest_prompt_seq = ev.seq;
                    latest_prompt = serde_json::from_str::<serde_json::Value>(&ev.payload_json)
                        .ok()
                        .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_string))
                        .unwrap_or_default();
                }
                "run_completed" | "run_cancelled" | "run_dismissed" => {
                    latest_terminal_seq = ev.seq;
                }
                _ => {}
            }
        }
        if latest_prompt_seq > latest_terminal_seq {
            let tool_calls_completed = events
                .iter()
                .filter(|ev| ev.seq > latest_prompt_seq && ev.event_type == "tool_result")
                .count();
            out.push(InterruptedRun {
                session_id: s.id,
                workspace_id: s.workspace_id,
                title: s.title,
                repo_cwd: s.repo_cwd,
                provider_id: s.provider_id,
                model: s.model,
                last_prompt: latest_prompt,
                head_seq: s.head_seq,
                tool_calls_completed,
                updated_at_ms: s.updated_at_ms,
            });
        }
    }
    Ok(out)
}

pub fn dismiss_interrupted_run(
    conn: &Connection,
    session_id: &str,
) -> Result<SessionEvent, String> {
    append_event(
        conn,
        session_id,
        "run_dismissed",
        r#"{"reason":"user_dismissed"}"#,
    )
}

#[tauri::command]
pub fn engine_session_revert(
    store: State<'_, AgentStoreState>,
    session_id: String,
    to_seq: i64,
) -> Result<SessionSummary, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    revert_session(&conn, &session_id, to_seq)
}

#[tauri::command]
pub fn engine_interrupted_runs(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
) -> Result<Vec<InterruptedRun>, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    list_interrupted_runs(&conn, &workspace_id, 5)
}

#[tauri::command]
pub fn engine_interrupted_run_dismiss(
    store: State<'_, AgentStoreState>,
    session_id: String,
) -> Result<bool, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    dismiss_interrupted_run(&conn, &session_id)?;
    Ok(true)
}

#[tauri::command]
pub fn engine_memory_save(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
    title: String,
    content: String,
    scope_tag: Option<String>,
    salience: Option<f64>,
) -> Result<MemoryEntry, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    save_memory(
        &conn,
        &workspace_id,
        &title,
        &content,
        scope_tag.as_deref(),
        salience,
    )
}

#[tauri::command]
pub fn engine_memory_search(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<MemoryEntry>, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    search_memories(&conn, &workspace_id, &query, limit.unwrap_or(10))
}

#[tauri::command]
pub fn engine_memory_delete(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
    id: String,
) -> Result<DeleteResult, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    let removed = delete_memory(&conn, &workspace_id, &id)?;
    Ok(DeleteResult { removed })
}

#[tauri::command]
pub fn engine_memory_update(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
    id: String,
    title: Option<String>,
    content: Option<String>,
    scope_tag: Option<String>,
    salience: Option<f64>,
) -> Result<MemoryEntry, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    update_memory(
        &conn,
        &workspace_id,
        &id,
        title.as_deref(),
        content.as_deref(),
        scope_tag.as_deref(),
        salience,
    )
}

#[tauri::command]
pub fn engine_memory_clear(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let conn = store.0.lock().map_err(|_| "agent store lock poisoned")?;
    let cleared = clear_memories(&conn, &workspace_id)?;
    Ok(serde_json::json!({ "cleared": cleared }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_runs_detects_crashed_sessions_ignores_completed_and_clears_on_dismiss() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();

        let crashed = create_session(&conn, "company", "Crashed run", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(&conn, &crashed.id, "user_prompt", r#"{"text":"refactor auth"}"#).unwrap();
        append_event(&conn, &crashed.id, "tool_call", r#"{"tool":"read_file"}"#).unwrap();
        append_event(&conn, &crashed.id, "tool_result", r#"{"ok":true}"#).unwrap();

        let incomplete = create_session(&conn, "company", "Incomplete run", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(&conn, &incomplete.id, "user_prompt", r#"{"text":"fix tests"}"#).unwrap();
        append_event(&conn, &incomplete.id, "run_incomplete", r#"{"error":"network"}"#).unwrap();

        let done = create_session(&conn, "company", "Done run", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(&conn, &done.id, "user_prompt", r#"{"text":"hi"}"#).unwrap();
        append_event(&conn, &done.id, "run_completed", r#"{"turns":1}"#).unwrap();

        let cancelled = create_session(&conn, "company", "Cancelled run", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(&conn, &cancelled.id, "user_prompt", r#"{"text":"bye"}"#).unwrap();
        append_event(&conn, &cancelled.id, "run_cancelled", r#"{"turn":1}"#).unwrap();

        let found = list_interrupted_runs(&conn, "company", 10).unwrap();
        assert_eq!(found.len(), 2);
        let c = found.iter().find(|r| r.session_id == crashed.id).unwrap();
        assert_eq!(c.last_prompt, "refactor auth");
        assert_eq!(c.tool_calls_completed, 1);
        let inc = found.iter().find(|r| r.session_id == incomplete.id).unwrap();
        assert_eq!(inc.last_prompt, "fix tests");
        assert_eq!(inc.tool_calls_completed, 0);

        dismiss_interrupted_run(&conn, &crashed.id).unwrap();
        let after = list_interrupted_runs(&conn, "company", 10).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].session_id, incomplete.id);
        assert!(verify_session_chain(&conn, &crashed.id).unwrap().ok);
    }

    #[test]
    fn event_chain_verifies_detects_tamper_forks_and_reverts() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let s = create_session(&conn, "company", "Fix auth", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(&conn, &s.id, "user_prompt", r#"{"text":"hi"}"#).unwrap();
        append_event(&conn, &s.id, "tool_call", r#"{"tool":"read_file"}"#).unwrap();
        append_event(&conn, &s.id, "assistant_message", r#"{"text":"done"}"#).unwrap();

        let v = verify_session_chain(&conn, &s.id).unwrap();
        assert!(v.ok && v.checked == 3);

        // Fork at seq 2 produces an independent valid branch with lineage.
        let branch = fork_session(&conn, &s.id, 2, Some("Alt branch")).unwrap();
        assert_eq!(branch.head_seq, 2);
        assert_eq!(branch.forked_from_session_id.as_deref(), Some(s.id.as_str()));
        assert_eq!(branch.forked_from_seq, Some(2));
        assert!(verify_session_chain(&conn, &branch.id).unwrap().ok);

        // Revert main session back to seq 1 stays chain-valid.
        let rev = revert_session(&conn, &s.id, 1).unwrap();
        assert_eq!(rev.head_seq, 1);
        assert!(verify_session_chain(&conn, &s.id).unwrap().ok);

        // Tampering with payload breaks SHA-256 verification.
        conn.execute(
            "UPDATE agent_events SET payload_json = '{\"text\":\"hacked\"}' WHERE session_id = ?1 AND seq = 1",
            params![s.id],
        )
        .unwrap();
        let bad = verify_session_chain(&conn, &s.id).unwrap();
        assert!(!bad.ok);
        assert_eq!(bad.broken_at_seq, Some(1));
    }

    #[test]
    fn fts5_memory_isolates_workspaces_redacts_secrets_and_recalls() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();

        save_memory(
            &conn,
            "company",
            "Auth middleware rule",
            "Always verify JWT issuer before parsing claims.",
            Some("security"),
            Some(3.0),
        )
        .unwrap();
        save_memory(
            &conn,
            "personal",
            "Auth hobby note",
            "Personal oauth experiment",
            Some("notes"),
            Some(1.0),
        )
        .unwrap();
        let secret_mem = save_memory(
            &conn,
            "company",
            "Bad paste",
            "my key is sk-live-secret9999",
            None,
            None,
        )
        .unwrap();
        assert!(secret_mem.content.contains("[REDACTED"));

        // Workspace isolation: company search never returns personal memory.
        let hits = search_memories(&conn, "company", "auth", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Auth middleware rule");

        // Punctuation-heavy query never breaks FTS5 syntax.
        let safe = search_memories(&conn, "company", "auth-middleware \"OR\" *", 5).unwrap();
        assert_eq!(safe.len(), 1);

        let ctx = recall_memories_context(&conn, "company", "JWT issuer", 3, 512).unwrap();
        assert!(ctx.contains("Auth middleware rule"));
        assert!(!ctx.contains("Personal oauth"));
    }

    #[test]
    fn memory_update_preserves_and_clamps_salience_like_creation() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let memory = save_memory(&conn, "company", "Title", "Content", None, Some(7.5)).unwrap();
        let updated = update_memory(&conn, "company", &memory.id, Some("New title"), None, None, None).unwrap();
        assert_eq!(updated.salience, 7.5);
        let updated = update_memory(&conn, "company", &memory.id, None, None, None, Some(20.0)).unwrap();
        assert_eq!(updated.salience, 10.0);
        let updated = update_memory(&conn, "company", &memory.id, None, None, None, Some(0.0)).unwrap();
        assert_eq!(updated.salience, 0.1);
        assert_eq!(list_memories(&conn, "company", 10).unwrap()[0].salience, 0.1);
    }

    #[test]
    fn memory_update_and_clear_work_and_refresh_fts() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let m1 = save_memory(&conn, "company", "Old title", "alpha legacy content", None, None).unwrap();
        let _m2 = save_memory(&conn, "company", "Second note", "beta keep note", None, None).unwrap();

        let updated = update_memory(
            &conn,
            "company",
            &m1.id,
            Some("New title"),
            Some("gamma refreshed content"),
            Some("updated"),
            Some(0.85),
        )
        .unwrap();
        assert_eq!(updated.title, "New title");
        assert_eq!(updated.content, "gamma refreshed content");
        assert_eq!(updated.scope_tag, "updated");

        let new_hits = search_memories(&conn, "company", "gamma", 10).unwrap();
        assert_eq!(new_hits.len(), 1);
        assert_eq!(new_hits[0].id, m1.id);
        let old_hits = search_memories(&conn, "company", "legacy", 10).unwrap();
        assert!(old_hits.is_empty());

        let cleared = clear_memories(&conn, "company").unwrap();
        assert_eq!(cleared, 2);
        assert!(list_memories(&conn, "company", 10).unwrap().is_empty());
    }

    #[test]
    fn search_session_excerpts_returns_snippets_across_multiple_sessions() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();

        let s1 = create_session(&conn, "company", "Auth refactor", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(
            &conn,
            &s1.id,
            "user_prompt",
            r#"{"text":"Please fix the JWT token refresh bug in auth middleware"}"#,
        )
        .unwrap();

        let s2 = create_session(&conn, "company", "API hardening", "/repo", "openai", "gpt-4.1").unwrap();
        append_event(
            &conn,
            &s2.id,
            "assistant_message",
            r#"{"text":"Updated JWT validation to check issuer before expiry"}"#,
        )
        .unwrap();

        let s3 = create_session(&conn, "personal", "Private notes", "/home", "openai", "gpt-4.1").unwrap();
        append_event(
            &conn,
            &s3.id,
            "user_prompt",
            r#"{"text":"Personal JWT experiment"}"#,
        )
        .unwrap();

        let hits = search_session_excerpts(&conn, "company", "JWT", 10).unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|h| h.snippet.len() <= 280));
        assert!(hits.iter().all(|h| h.snippet.contains("JWT")));
        assert!(!hits.iter().any(|h| h.session_id == s3.id));
    }

    #[test]
    fn update_memory_sanitizes_scope_tag_like_save_memory() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let mem = save_memory(&conn, "company", "Tag test", "content", Some("Initial"), None).unwrap();
        assert_eq!(mem.scope_tag, "initial");

        let updated = update_memory(
            &conn,
            "company",
            &mem.id,
            None,
            None,
            Some("  Auth / Sec! v2.1  "),
            None,
        )
        .unwrap();
        assert_eq!(updated.scope_tag, "authsecv2.1");

        let fallback = update_memory(&conn, "company", &mem.id, None, None, Some("!!!"), None).unwrap();
        assert_eq!(fallback.scope_tag, "general");
    }

    #[test]
    fn fts5_agent_events_bm25_ranks_and_migrates_existing_events() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let s1 = create_session(&conn, "company", "Alpha session", "/repo", "openai-api", "gpt-5").unwrap();
        let s2 = create_session(&conn, "company", "Beta session", "/repo", "openai-api", "gpt-5").unwrap();
        append_event(
            &conn,
            &s1.id,
            "assistant_message",
            r#"{"text":"Refactored rust analyzer protocol handler"}"#,
        )
        .unwrap();
        append_event(
            &conn,
            &s2.id,
            "assistant_message",
            r#"{"text":"rust rust rust rust analyzer framing"}"#,
        )
        .unwrap();

        // Simulate a legacy DB that had rows before FTS5 backfill ran.
        conn.execute("DELETE FROM agent_events_fts", []).unwrap();
        conn.execute_batch(BACKFILL_EVENTS_FTS_SQL).unwrap();

        let hits = search_session_excerpts(&conn, "company", "rust analyzer", 10).unwrap();
        assert_eq!(hits.len(), 2);
        // Punctuation-heavy query never errors.
        let safe = search_session_excerpts(&conn, "company", "rust: (analyzer)!", 10).unwrap();
        assert!(!safe.is_empty());
    }

    #[test]
    fn compute_usage_analytics_aggregates_runs_cache_hit_rate_and_models() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let s1 = create_session(&conn, "company", "Run A", "/repo", "anthropic-api", "claude-sonnet-4-6").unwrap();
        append_event(
            &conn,
            &s1.id,
            "run_completed",
            r#"{"turns":4,"inputTokens":1000,"outputTokens":200,"cacheReadTokens":3000,"cacheCreationTokens":100,"tokensPerSec":55.0}"#,
        )
        .unwrap();
        let out = compute_usage_analytics(&conn, Some("company"), 30).unwrap();
        assert_eq!(out["totals"]["runs"], 1);
        assert_eq!(out["totals"]["inputTokens"], 1000);
        assert_eq!(out["totals"]["cacheReadTokens"], 3000);
        assert_eq!(out["totals"]["cacheHitRatePct"], 75.0);
        assert_eq!(out["byModel"].as_array().unwrap().len(), 1);
    }
}

pub fn compute_usage_analytics(
    conn: &Connection,
    workspace_id: Option<&str>,
    days: u64,
) -> Result<serde_json::Value, String> {
    let window_days = days.clamp(1, 365);
    let cutoff_ms = now_epoch_ms().saturating_sub(window_days.saturating_mul(86_400_000)) as i64;
    let ws_filter = workspace_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(validate_ws)
        .transpose()?;

    let sql = if ws_filter.is_some() {
        "SELECT s.provider_id, s.model, e.payload_json
         FROM agent_events e
         JOIN agent_sessions s ON s.id = e.session_id
         WHERE e.event_type = 'run_completed'
           AND e.created_at_ms >= ?1
           AND s.workspace_id = ?2"
    } else {
        "SELECT s.provider_id, s.model, e.payload_json
         FROM agent_events e
         JOIN agent_sessions s ON s.id = e.session_id
         WHERE e.event_type = 'run_completed'
           AND e.created_at_ms >= ?1"
    };
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("Failed preparing analytics query: {e}"))?;

    #[derive(Default)]
    struct Bucket {
        runs: u64,
        turns: u64,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_creation_tokens: u64,
        tps_sum: f64,
        tps_count: u64,
        cost_usd: f64,
        savings_usd: f64,
    }

    let mut total = Bucket::default();
    let mut by_model: std::collections::BTreeMap<(String, String), Bucket> =
        std::collections::BTreeMap::new();

    let mut ingest = |provider: String, model: String, payload_json: String| {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
            return;
        };
        let turns = val.get("turns").and_then(|v| v.as_u64()).unwrap_or(0);
        let in_tok = val.get("inputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let out_tok = val.get("outputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let cr_tok = val.get("cacheReadTokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let cc_tok = val.get("cacheCreationTokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let tps = val.get("tokensPerSec").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let cost = crate::providers::estimate_model_cost_usd(&provider, &model, in_tok, out_tok);
        let full_cached_val = crate::providers::estimate_model_cost_usd(&provider, &model, cr_tok, 0);
        let savings = full_cached_val * 0.9;

        for b in [&mut total, by_model.entry((provider, model)).or_default()] {
            b.runs += 1;
            b.turns += turns;
            b.input_tokens += in_tok;
            b.output_tokens += out_tok;
            b.cache_read_tokens += cr_tok;
            b.cache_creation_tokens += cc_tok;
            b.cost_usd += cost;
            b.savings_usd += savings;
            if tps > 0.0 {
                b.tps_sum += tps;
                b.tps_count += 1;
            }
        }
    };

    if let Some(ref ws) = ws_filter {
        let rows = stmt
            .query_map(params![cutoff_ms, ws], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("Analytics query failed: {e}"))?;
        for row in rows.flatten() {
            ingest(row.0, row.1, row.2);
        }
    } else {
        let rows = stmt
            .query_map(params![cutoff_ms], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("Analytics query failed: {e}"))?;
        for row in rows.flatten() {
            ingest(row.0, row.1, row.2);
        }
    }

    let pct = |b: &Bucket| -> f64 {
        let denom = b.input_tokens.saturating_add(b.cache_read_tokens);
        if denom == 0 {
            0.0
        } else {
            ((b.cache_read_tokens as f64 / denom as f64) * 1000.0).round() / 10.0
        }
    };
    let avg_tps = |b: &Bucket| -> f64 {
        if b.tps_count == 0 {
            0.0
        } else {
            ((b.tps_sum / b.tps_count as f64) * 10.0).round() / 10.0
        }
    };
    let models_json: Vec<serde_json::Value> = by_model
        .into_iter()
        .map(|((provider, model), b)| {
            serde_json::json!({
                "provider": provider,
                "model": model,
                "runs": b.runs,
                "turns": b.turns,
                "inputTokens": b.input_tokens,
                "outputTokens": b.output_tokens,
                "cacheReadTokens": b.cache_read_tokens,
                "cacheCreationTokens": b.cache_creation_tokens,
                "cacheHitRatePct": pct(&b),
                "avgTokensPerSec": avg_tps(&b),
                "estimatedCostUsd": (b.cost_usd * 10_000.0).round() / 10_000.0,
                "estimatedCacheSavingsUsd": (b.savings_usd * 10_000.0).round() / 10_000.0,
            })
        })
        .collect();

    Ok(serde_json::json!({
        "windowDays": window_days,
        "workspaceId": ws_filter,
        "totals": {
            "runs": total.runs,
            "turns": total.turns,
            "inputTokens": total.input_tokens,
            "outputTokens": total.output_tokens,
            "cacheReadTokens": total.cache_read_tokens,
            "cacheCreationTokens": total.cache_creation_tokens,
            "cacheHitRatePct": pct(&total),
            "avgTokensPerSec": avg_tps(&total),
            "estimatedCostUsd": (total.cost_usd * 10_000.0).round() / 10_000.0,
            "estimatedCacheSavingsUsd": (total.savings_usd * 10_000.0).round() / 10_000.0,
        },
        "byModel": models_json,
    }))
}

#[tauri::command]
pub fn engine_usage_analytics(
    store: tauri::State<'_, AgentStoreState>,
    workspace_id: Option<String>,
    days: Option<u64>,
) -> Result<serde_json::Value, String> {
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    compute_usage_analytics(&conn, workspace_id.as_deref(), days.unwrap_or(30))
}

#[tauri::command]
pub fn engine_memory_search_hybrid(
    store: State<'_, AgentStoreState>,
    workspace_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<ScoredMemoryEntry>, String> {
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    search_memories_hybrid(&conn, &workspace_id, &query, limit.unwrap_or(10))
}

#[cfg(test)]
mod hybrid_memory_tests {
    use super::*;

    #[test]
    fn hybrid_memory_recalls_morphological_and_paraphrase_matches_without_exact_fts_hit() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        save_memory(
            &conn,
            "ws1",
            "OAuth refresh token expiration handling",
            "Always refresh tokens before expiry to avoid authentication failures.",
            Some("auth"),
            Some(1.0),
        )
        .unwrap();
        let hits = search_memories_hybrid(&conn, "ws1", "authentication expiry", 5).unwrap();
        assert!(!hits.is_empty(), "expected semantic/hybrid recall hit");
        assert!(hits[0].entry.title.contains("OAuth refresh token"));
    }

    #[test]
    fn hybrid_memory_ranks_exact_keyword_plus_semantic_match_first() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        save_memory(
            &conn,
            "ws1",
            "UI spacing guidelines",
            "Use 8px grid alignment across settings screens.",
            Some("design"),
            Some(1.0),
        )
        .unwrap();
        save_memory(
            &conn,
            "ws1",
            "Rust compiler caching",
            "Cargo incremental compilation speeds up local Rust builds.",
            Some("build"),
            Some(1.0),
        )
        .unwrap();
        let hits = search_memories_hybrid(&conn, "ws1", "Rust compiler", 5).unwrap();
        assert_eq!(hits[0].entry.title, "Rust compiler caching");
        assert!(hits[0].fts_rank.is_some());
    }

    #[test]
    fn hybrid_memory_respects_workspace_isolation_and_unrelated_query_floor() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        save_memory(
            &conn,
            "ws_alpha",
            "Database migration plan",
            "Keep SQLite WAL mode enabled during schema upgrades.",
            Some("db"),
            Some(1.0),
        )
        .unwrap();
        let wrong_ws = search_memories_hybrid(&conn, "ws_beta", "database migration", 5).unwrap();
        assert!(wrong_ws.is_empty());

        let unrelated = search_memories_hybrid(&conn, "ws_alpha", "zzzz qqqq xxxx", 5).unwrap();
        assert!(unrelated.is_empty());
    }

    #[test]
    fn hybrid_memory_keeps_vectors_synced_on_update_and_delete() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let conn = store.0.lock().unwrap();
        let m = save_memory(
            &conn,
            "ws1",
            "Initial note",
            "Old alpha topic content",
            Some("general"),
            Some(1.0),
        )
        .unwrap();
        let updated = update_memory(
            &conn,
            "ws1",
            &m.id,
            Some("Updated kubernetes rollout"),
            Some("Canary deployment checks for cluster nodes"),
            None,
            None,
        )
        .unwrap();
        let hits = search_memories_hybrid(&conn, "ws1", "kubernetes canary", 5).unwrap();
        assert!(!hits.is_empty() && hits[0].entry.id == updated.id);

        assert!(delete_memory(&conn, "ws1", &m.id).unwrap());
        let after_del: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_memory_vectors WHERE memory_id = ?1",
                params![m.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after_del, 0);
    }
}
