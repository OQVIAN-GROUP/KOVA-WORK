//! Harness Governor: per-agent circuit breaker, persistent Harness²-style
//! experience reflections, budget enforcement, and local CLI readiness checks.

use crate::util::{
    hive_root, now_epoch_ms, read_json_capped, require_json_object, required_json_field,
    write_json_atomic,
};
use std::io::Read;
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::State;

const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_MAX_FAILURES: u32 = 10;
const DEFAULT_COOLDOWN_MS: u64 = 120_000;
const MAX_REFLECTIONS: usize = 200;
const CLI_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const CLI_PROBE_MAX_BYTES: usize = 4 * 1024;
const DEFAULT_HALF_OPEN_LEASE_MS: u64 = 120_000;
static REFLECT_SEQ: AtomicU64 = AtomicU64::new(1);
static BREAKER_FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static HALF_OPEN_LEASES: OnceLock<Mutex<BTreeMap<String, u64>>> = OnceLock::new();

fn breaker_file_lock() -> std::sync::MutexGuard<'static, ()> {
    BREAKER_FILE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn half_open_leases() -> std::sync::MutexGuard<'static, BTreeMap<String, u64>> {
    HALF_OPEN_LEASES
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn canonical_breaker_id(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

#[derive(Default)]
pub struct GovernorLock(Mutex<()>);

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

// ---------------------------------------------------------------------------
// 1. Per-Agent Circuit Breaker
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BreakerState {
    Closed,
    Open,
    HalfOpen,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentBreaker {
    pub agent_id: String,
    pub state: BreakerState,
    pub consecutive_failures: u32,
    pub max_failures: u32,
    pub opened_at_ms: Option<u64>,
    pub cooldown_ms: u64,
    pub updated_at_ms: u64,
}

fn effective_opened_at_ms(b: &AgentBreaker) -> u64 {
    b.opened_at_ms.unwrap_or(b.updated_at_ms)
}

fn eval_effective_state(b: &AgentBreaker, now: u64) -> BreakerState {
    match b.state {
        BreakerState::Open => {
            let opened = effective_opened_at_ms(b);
            if now.saturating_sub(opened) >= b.cooldown_ms {
                return BreakerState::HalfOpen;
            }
            BreakerState::Open
        }
        ref other => other.clone(),
    }
}

fn apply_outcome(
    existing: Option<AgentBreaker>,
    agent_id: &str,
    ok: bool,
    max_failures: u32,
    cooldown_ms: u64,
    now: u64,
) -> (AgentBreaker, Option<&'static str>) {
    let canonical = canonical_breaker_id(agent_id);
    let had_existing = existing.is_some();
    let mut b = existing.unwrap_or(AgentBreaker {
        agent_id: canonical.clone(),
        state: BreakerState::Closed,
        consecutive_failures: 0,
        max_failures: max_failures.clamp(1, 20),
        opened_at_ms: None,
        cooldown_ms: cooldown_ms.clamp(1_000, 3_600_000),
        updated_at_ms: now,
    });
    b.agent_id = canonical;
    if !had_existing {
        b.max_failures = max_failures.clamp(1, 20);
        b.cooldown_ms = cooldown_ms.clamp(1_000, 3_600_000);
    } else {
        b.max_failures = b.max_failures.clamp(1, 20);
        b.cooldown_ms = b.cooldown_ms.clamp(1_000, 3_600_000);
    }
    b.updated_at_ms = now;

    let eff = eval_effective_state(&b, now);
    if ok {
        // A success before the cooldown elapsed must not clear a tripped breaker
        // (otherwise an agent can flip fail->ok during cooldown and bypass it).
        let pre_cooldown_open = matches!(b.state, BreakerState::Open)
            && now < effective_opened_at_ms(&b).saturating_add(b.cooldown_ms);
        if pre_cooldown_open {
            // Preserve a concrete opened_at_ms if legacy state omitted it.
            if b.opened_at_ms.is_none() {
                b.opened_at_ms = Some(effective_opened_at_ms(&b));
            }
            return (b, None);
        }
        let recovered = matches!(eff, BreakerState::Open | BreakerState::HalfOpen);
        b.state = BreakerState::Closed;
        b.consecutive_failures = 0;
        b.opened_at_ms = None;
        return (b, if recovered { Some("breaker_recovered") } else { None });
    }

    if matches!(eff, BreakerState::Open) {
        // In-flight failures arriving while already Open during cooldown must NOT
        // reset opened_at_ms (prevents indefinite lockout extension).
        b.consecutive_failures = b.consecutive_failures.saturating_add(1).min(b.max_failures);
        if b.opened_at_ms.is_none() {
            b.opened_at_ms = Some(effective_opened_at_ms(&b));
        }
        return (b, None);
    }

    b.consecutive_failures = b.consecutive_failures.saturating_add(1);
    if matches!(eff, BreakerState::HalfOpen) || b.consecutive_failures >= b.max_failures {
        let newly_opened = !matches!(b.state, BreakerState::Open);
        b.state = BreakerState::Open;
        b.opened_at_ms = Some(now);
        b.consecutive_failures = b.consecutive_failures.min(b.max_failures);
        (b, if newly_opened { Some("breaker_tripped") } else { None })
    } else {
        b.state = BreakerState::Closed;
        (b, None)
    }
}

fn parse_breakers_value(
    val: &serde_json::Value,
    path: &Path,
) -> Result<BTreeMap<String, AgentBreaker>, String> {
    let map = required_json_field(val, path, "breakers")?;
    serde_json::from_value(map).map_err(|e| format!("corrupt breakers.json: {e}"))
}

fn read_breakers() -> Result<BTreeMap<String, AgentBreaker>, String> {
    let path = hive_root()?.join("breakers.json");
    let val = read_json_capped(&path, MAX_JSON_BYTES, json!({ "breakers": {} }))?;
    parse_breakers_value(&val, &path)
}

fn write_breakers(map: &BTreeMap<String, AgentBreaker>) -> Result<(), String> {
    let path = hive_root()?.join("breakers.json");
    write_json_atomic(&path, &json!({ "breakers": map }), MAX_JSON_BYTES)
}

fn find_breaker_key_case_insensitive(
    map: &BTreeMap<String, AgentBreaker>,
    canonical_id: &str,
) -> Option<String> {
    if map.contains_key(canonical_id) {
        return Some(canonical_id.to_string());
    }
    map.keys()
        .find(|k| canonical_breaker_id(k) == canonical_id)
        .cloned()
}

fn eval_cooldown_secs_from_map(
    map: &BTreeMap<String, AgentBreaker>,
    canonical_id: &str,
    now: u64,
) -> Option<(BreakerState, Option<u64>)> {
    let key = find_breaker_key_case_insensitive(map, canonical_id)?;
    let b = map.get(&key)?;
    let eff = eval_effective_state(b, now);
    if eff != BreakerState::Open {
        return Some((eff, None));
    }
    let opened = effective_opened_at_ms(b);
    let remain_ms = opened.saturating_add(b.cooldown_ms).saturating_sub(now);
    Some((eff, Some(remain_ms.div_ceil(1000).max(1))))
}

fn try_acquire_half_open_lease_in_memory(
    leases: &mut BTreeMap<String, u64>,
    canonical_id: &str,
    now: u64,
    lease_ms: u64,
) -> Option<u64> {
    if let Some(&expires_at) = leases.get(canonical_id) {
        if now < expires_at {
            return Some(expires_at.saturating_sub(now).div_ceil(1000).max(1));
        }
    }
    leases.insert(canonical_id.to_string(), now.saturating_add(lease_ms.clamp(1_000, 3_600_000)));
    None
}

/// Returns canonical lowercase IDs of agents/providers whose circuit breaker is currently `open`.
/// Used by `router.rs` to automatically fail over to healthy providers.
pub fn open_breaker_ids() -> Vec<String> {
    let _file_guard = breaker_file_lock();
    let Ok(map) = read_breakers() else {
        return Vec::new();
    };
    let now = now_epoch_ms();
    let mut ids: Vec<String> = map
        .into_values()
        .filter(|b| eval_effective_state(b, now) == BreakerState::Open)
        .map(|b| canonical_breaker_id(&b.agent_id))
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Returns remaining cooldown seconds if `agent_id`'s circuit breaker is currently `open`.
pub fn open_breaker_cooldown_secs(agent_id: &str) -> Option<u64> {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return None;
    }
    let _file_guard = breaker_file_lock();
    let map = read_breakers().ok()?;
    let now = now_epoch_ms();
    eval_cooldown_secs_from_map(&map, &canonical, now).and_then(|(_, secs)| secs)
}

/// Atomically checks breaker state and acquires a single-probe lease when `HalfOpen`
/// so concurrent callers cannot stampede a recovering provider.
/// Returns `Ok(true)` if caller holds a HalfOpen probe lease (must call `release_breaker_probe`
/// if it exits without calling `record_breaker_internal`), `Ok(false)` if breaker is Closed,
/// or `Err(remaining_secs)` if blocked by Open cooldown or an active HalfOpen probe.
pub fn try_acquire_breaker_slot(agent_id: &str, lease_ms: Option<u64>) -> Result<bool, u64> {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return Ok(false);
    }
    let _file_guard = breaker_file_lock();
    let Ok(map) = read_breakers() else {
        return Ok(false);
    };
    let now = now_epoch_ms();
    let Some((eff, cooldown)) = eval_cooldown_secs_from_map(&map, &canonical, now) else {
        return Ok(false);
    };
    match eff {
        BreakerState::Closed => Ok(false),
        BreakerState::Open => Err(cooldown.unwrap_or(1)),
        BreakerState::HalfOpen => {
            let mut leases = half_open_leases();
            match try_acquire_half_open_lease_in_memory(
                &mut leases,
                &canonical,
                now,
                lease_ms.unwrap_or(DEFAULT_HALF_OPEN_LEASE_MS),
            ) {
                None => Ok(true),
                Some(remain_secs) => Err(remain_secs),
            }
        }
    }
}

/// Releases an in-flight `HalfOpen` probe lease (e.g., if a run was cancelled before reporting).
pub fn release_breaker_probe(agent_id: &str) {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return;
    }
    let mut leases = half_open_leases();
    leases.remove(&canonical);
}

#[tauri::command]
pub fn harness_breaker_status(
    lock: State<'_, GovernorLock>,
    agent_id: Option<String>,
) -> Result<Vec<AgentBreaker>, String> {
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = breaker_file_lock();
    let now = now_epoch_ms();
    let map = read_breakers()?;
    let filter = agent_id
        .map(|s| canonical_breaker_id(&s))
        .filter(|s| !s.is_empty());
    Ok(map
        .into_values()
        .filter(|b| {
            filter
                .as_deref()
                .is_none_or(|id| canonical_breaker_id(&b.agent_id) == id)
        })
        .map(|mut b| {
            b.agent_id = canonical_breaker_id(&b.agent_id);
            b.state = eval_effective_state(&b, now);
            b
        })
        .collect())
}

/// Shared Rust helper so both Tauri IPC and `runner.rs` update the circuit breaker atomically.
pub fn record_breaker_internal(
    agent_id: &str,
    ok: bool,
    max_failures: Option<u32>,
    cooldown_ms: Option<u64>,
) -> Result<AgentBreaker, String> {
    let canonical = canonical_breaker_id(agent_id);
    if !valid_id(&canonical) {
        return Err("invalid agent_id".to_string());
    }
    let (updated, event_kind) = {
        let _file_guard = breaker_file_lock();
        let mut map = read_breakers()?;
        let existing = find_breaker_key_case_insensitive(&map, &canonical)
            .and_then(|k| map.remove(&k));
        let (updated, event_kind) = apply_outcome(
            existing,
            &canonical,
            ok,
            max_failures.unwrap_or(DEFAULT_MAX_FAILURES),
            cooldown_ms.unwrap_or(DEFAULT_COOLDOWN_MS),
            now_epoch_ms(),
        );
        map.insert(canonical.clone(), updated.clone());
        write_breakers(&map)?;
        half_open_leases().remove(&canonical);
        (updated, event_kind)
    };
    if let Some(ev) = event_kind {
        crate::events::publish(
            ev,
            &canonical,
            json!({
                "agentId": canonical,
                "state": updated.state,
                "consecutiveFailures": updated.consecutive_failures,
            }),
        );
        crate::audit::record_event(
            "governor",
            ev,
            &canonical,
            json!({ "consecutiveFailures": updated.consecutive_failures }),
        );
    }
    Ok(updated)
}

#[tauri::command]
pub fn harness_breaker_record(
    lock: State<'_, GovernorLock>,
    agent_id: String,
    ok: bool,
    max_failures: Option<u32>,
    cooldown_ms: Option<u64>,
) -> Result<AgentBreaker, String> {
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    record_breaker_internal(&agent_id, ok, max_failures, cooldown_ms)
}

#[tauri::command]
pub fn harness_breaker_reset_all(lock: State<'_, GovernorLock>) -> Result<usize, String> {
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = breaker_file_lock();
    let map = read_breakers()?;
    let cleared = map.len();
    write_breakers(&Default::default())?;
    Ok(cleared)
}

#[tauri::command]
pub fn harness_breaker_reset(
    lock: State<'_, GovernorLock>,
    agent_id: String,
) -> Result<bool, String> {
    let canonical = canonical_breaker_id(&agent_id);
    if !valid_id(&canonical) {
        return Err("invalid agent_id".to_string());
    }
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = breaker_file_lock();
    let mut map = read_breakers()?;
    let matching_keys: Vec<String> = map
        .keys()
        .filter(|k| canonical_breaker_id(k) == canonical)
        .cloned()
        .collect();
    let mut removed = false;
    for k in matching_keys {
        removed |= map.remove(&k).is_some();
    }
    if removed {
        write_breakers(&map)?;
    }
    half_open_leases().remove(&canonical);
    Ok(removed)
}

// ---------------------------------------------------------------------------
// 2. Harness² Experience Reflections (compact persistent lessons)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReflectionEntry {
    pub id: String,
    pub task_id: String,
    pub agent_id: String,
    pub domain: String,
    pub outcome: String,
    pub lesson: String,
    pub created_at: u64,
}

fn parse_reflections_value(
    val: &serde_json::Value,
    path: &Path,
) -> Result<Vec<ReflectionEntry>, String> {
    let arr = required_json_field(val, path, "reflections")?;
    serde_json::from_value(arr).map_err(|e| format!("corrupt reflections.json: {e}"))
}

fn read_reflections() -> Result<Vec<ReflectionEntry>, String> {
    let path = hive_root()?.join("reflections.json");
    let val = read_json_capped(&path, MAX_JSON_BYTES, json!({ "reflections": [] }))?;
    parse_reflections_value(&val, &path)
}

fn write_reflections(list: &[ReflectionEntry]) -> Result<(), String> {
    let path = hive_root()?.join("reflections.json");
    write_json_atomic(&path, &json!({ "reflections": list }), MAX_JSON_BYTES)
}

/// Corpus-aware BM25 scoring (`k1 = 1.5, b = 0.75`) so rare technical terms
/// (like `refname`, `E0425`, `CORS`) decisively outrank generic words (`fix`, `error`).
fn bm25_score_reflection(
    doc_text: &str,
    full_query: &str,
    query_tokens: &[String],
    idf_map: &std::collections::HashMap<String, f64>,
    avg_dl: f64,
) -> f64 {
    if query_tokens.is_empty() {
        return 1.0;
    }
    let words: Vec<&str> = doc_text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|t| t.len() >= 2)
        .collect();
    let dl = words.len().max(1) as f64;
    let k1 = 1.5_f64;
    let b = 0.75_f64;

    let mut score = if doc_text.contains(full_query) { 2.5 } else { 0.0 };
    for tok in query_tokens {
        let tf = words.iter().filter(|w| **w == tok.as_str()).count() as f64;
        if tf > 0.0 {
            let idf = idf_map.get(tok).copied().unwrap_or(1.0);
            let denom = tf + k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
            score += idf * ((tf * (k1 + 1.0)) / denom);
        } else if doc_text.contains(tok.as_str()) {
            // Partial substring fallback for hyphenated identifiers.
            score += idf_map.get(tok).copied().unwrap_or(1.0) * 0.4;
        }
    }
    score
}

fn filter_reflections(
    list: Vec<ReflectionEntry>,
    query: Option<&str>,
    domain: Option<&str>,
    limit: usize,
) -> Vec<ReflectionEntry> {
    let q = query.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let d = domain.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let tokens: Vec<String> = q
        .as_deref()
        .map(|s| {
            let mut uniq = Vec::new();
            for t in s
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
                .filter(|t| t.len() >= 2)
            {
                let owned = t.to_string();
                if !uniq.contains(&owned) {
                    uniq.push(owned);
                }
            }
            uniq
        })
        .unwrap_or_default();

    let domain_filtered: Vec<(usize, ReflectionEntry)> = list
        .into_iter()
        .enumerate()
        .filter(|(_, r)| {
            d.as_deref()
                .is_none_or(|dom| r.domain.to_ascii_lowercase() == dom)
        })
        .collect();

    let Some(full) = q.as_deref() else {
        return domain_filtered
            .into_iter()
            .rev()
            .take(limit.clamp(1, 500))
            .map(|(_, r)| r)
            .collect();
    };

    let docs: Vec<String> = domain_filtered
        .iter()
        .map(|(_, r)| {
            format!("{} {} {}", r.lesson, r.domain, r.outcome).to_ascii_lowercase()
        })
        .collect();
    let n_docs = docs.len().max(1) as f64;
    let avg_dl = docs
        .iter()
        .map(|doc| {
            doc.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
                .filter(|t| t.len() >= 2)
                .count() as f64
        })
        .sum::<f64>()
        / n_docs;

    let mut idf_map = std::collections::HashMap::new();
    for tok in &tokens {
        let df = docs.iter().filter(|doc| doc.contains(tok.as_str())).count() as f64;
        let idf = ((n_docs - df + 0.5) / (df + 0.5) + 1.0).ln();
        idf_map.insert(tok.clone(), idf.max(0.1));
    }

    let mut scored: Vec<(f64, usize, ReflectionEntry)> = domain_filtered
        .into_iter()
        .zip(docs.iter())
        .filter_map(|((idx, r), doc)| {
            let s = bm25_score_reflection(doc, full, &tokens, &idf_map, avg_dl);
            if s > 0.0 {
                Some((s, idx, r))
            } else {
                None
            }
        })
        .collect();

    // Highest BM25 score first; break ties by newest entry (higher index).
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
    });
    scored
        .into_iter()
        .take(limit.clamp(1, 500))
        .map(|(_, _, r)| r)
        .collect()
}

/// Shared Rust helper usable from both Tauri IPC and the `ox-ctx` MCP binary.
pub fn add_reflection_internal(
    task_id: &str,
    agent_id: &str,
    domain: &str,
    outcome: &str,
    lesson: &str,
) -> Result<ReflectionEntry, String> {
    if !valid_id(task_id) || !valid_id(agent_id) {
        return Err("invalid task_id or agent_id".to_string());
    }
    let clean_lesson: String = lesson.trim().chars().take(500).collect();
    if clean_lesson.is_empty() {
        return Err("lesson is required".to_string());
    }
    let ts = now_epoch_ms();
    let seq = REFLECT_SEQ.fetch_add(1, Ordering::Relaxed);
    let entry = ReflectionEntry {
        id: format!("ref-{ts}-{seq}"),
        task_id: task_id.to_string(),
        agent_id: agent_id.to_string(),
        domain: domain.trim().chars().take(48).collect(),
        outcome: outcome.trim().chars().take(32).collect(),
        lesson: clean_lesson,
        created_at: ts,
    };
    let mut list = read_reflections()?;
    list.push(entry.clone());
    if list.len() > MAX_REFLECTIONS {
        let drop_n = list.len() - MAX_REFLECTIONS;
        list.drain(0..drop_n);
    }
    write_reflections(&list)?;
    Ok(entry)
}

/// Shared Rust helper usable from both Tauri IPC and the `ox-ctx` MCP binary.
pub fn search_reflections_internal(
    query: Option<&str>,
    domain: Option<&str>,
    limit: usize,
) -> Result<Vec<ReflectionEntry>, String> {
    let list = read_reflections()?;
    Ok(filter_reflections(list, query, domain, limit))
}

#[tauri::command]
pub fn harness_reflection_add(
    lock: State<'_, GovernorLock>,
    task_id: String,
    agent_id: String,
    domain: String,
    outcome: String,
    lesson: String,
) -> Result<ReflectionEntry, String> {
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    add_reflection_internal(&task_id, &agent_id, &domain, &outcome, &lesson)
}

#[tauri::command]
pub fn harness_reflection_search(
    lock: State<'_, GovernorLock>,
    query: Option<String>,
    domain: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<ReflectionEntry>, String> {
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    search_reflections_internal(query.as_deref(), domain.as_deref(), limit.unwrap_or(10))
}

// ---------------------------------------------------------------------------
// 3. Budget Enforcement Preflight
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BudgetCheckResult {
    pub allowed: bool,
    pub status: &'static str,
    pub remaining_turns: i64,
    pub remaining_minutes: f64,
    pub remaining_cost_usd: f64,
    pub reason: String,
}

fn evaluate_budget(
    max_turns: i64,
    max_minutes: f64,
    max_cost_usd: f64,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
) -> BudgetCheckResult {
    let rem_turns = max_turns - used_turns;
    let rem_min = max_minutes - used_minutes;
    let rem_cost = max_cost_usd - used_cost_usd;

    if rem_turns <= 0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("turn budget exceeded ({used_turns}/{max_turns})"),
        };
    }
    if rem_min <= 0.0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("time budget exceeded ({used_minutes:.1}/{max_minutes:.1}m)"),
        };
    }
    if rem_cost <= 0.0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("cost budget exceeded (${used_cost_usd:.2}/${max_cost_usd:.2})"),
        };
    }

    let warn = (rem_turns as f64 / max_turns.max(1) as f64) <= 0.2
        || (rem_min / max_minutes.max(0.1)) <= 0.2
        || (rem_cost / max_cost_usd.max(0.01)) <= 0.2;

    BudgetCheckResult {
        allowed: true,
        status: if warn { "warn" } else { "ok" },
        remaining_turns: rem_turns,
        remaining_minutes: rem_min,
        remaining_cost_usd: rem_cost,
        reason: if warn {
            "approaching budget limit (>=80% used)".to_string()
        } else {
            "within budget".to_string()
        },
    }
}

fn parse_budget_values(
    val: &serde_json::Value,
    path: &Path,
) -> Result<(i64, f64, f64), String> {
    let object = require_json_object(val, path)?;
    let max_turns = match object.get("maxTurns") {
        None => 500,
        Some(v) => v.as_i64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxTurns\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    let max_minutes = match object.get("maxMinutes") {
        None => 1440.0,
        Some(v) => v.as_f64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxMinutes\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    let max_cost_usd = match object.get("maxCostUsd") {
        None => 1000.0,
        Some(v) => v.as_f64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxCostUsd\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    Ok((max_turns, max_minutes, max_cost_usd))
}

#[tauri::command]
pub fn harness_budget_check(
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
) -> Result<BudgetCheckResult, String> {
    let path = hive_root()?.join("budgets.json");
    let val = read_json_capped(
        &path,
        MAX_JSON_BYTES,
        json!({ "maxTurns": 500, "maxMinutes": 1440.0, "maxCostUsd": 1000.0 }),
    )?;
    let (max_turns, max_minutes, max_cost_usd) = parse_budget_values(&val, &path)?;
    Ok(evaluate_budget(
        max_turns,
        max_minutes,
        max_cost_usd,
        used_turns.max(0),
        used_minutes.max(0.0),
        used_cost_usd.max(0.0),
    ))
}

// ---------------------------------------------------------------------------
// 4. Local Agent CLI Readiness Probe
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub name: &'static str,
    pub available: bool,
}

pub(crate) struct CapturedProcessOutput {
    pub status_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

pub(crate) type OutputChunkCallback = Arc<dyn Fn(&str) + Send + Sync>;

fn spawn_capped_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    retain_bytes: usize,
    kill_bytes: usize,
    overflow_flag: Arc<AtomicBool>,
    on_chunk: Option<OutputChunkCallback>,
) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut retained = Vec::new();
        let mut total_read = 0usize;
        let mut truncated = false;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    total_read = total_read.saturating_add(n);
                    if retained.len() < retain_bytes {
                        let room = retain_bytes - retained.len();
                        let take = n.min(room);
                        retained.extend_from_slice(&buf[..take]);
                        if n > room {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                    if let Some(ref cb) = on_chunk {
                        cb(&String::from_utf8_lossy(&buf[..n]));
                    }
                    if total_read > kill_bytes {
                        overflow_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send((retained, truncated));
    });
    rx
}

struct ActiveChildClearGuard<'a>(&'a Arc<Mutex<Option<Child>>>);

impl Drop for ActiveChildClearGuard<'_> {
    fn drop(&mut self) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = slot.take() {
            if matches!(child.try_wait(), Ok(None)) {
                kill_process_tree(&mut child);
            }
        }
    }
}

/// Runs a subprocess with a wall-clock timeout, cooperative cancel check,
/// killable `active_child` slot, and streaming capped stdout/stderr readers.
pub(crate) fn run_command_captured_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    retain_bytes: usize,
    kill_bytes: usize,
    cancelled: Option<&AtomicBool>,
    active_child: Option<&Arc<Mutex<Option<Child>>>>,
) -> Result<CapturedProcessOutput, String> {
    run_command_captured_with_stream(
        cmd,
        timeout,
        retain_bytes,
        kill_bytes,
        cancelled,
        active_child,
        None,
    )
}

pub(crate) fn run_command_captured_with_stream(
    cmd: &mut Command,
    timeout: Duration,
    retain_bytes: usize,
    kill_bytes: usize,
    cancelled: Option<&AtomicBool>,
    active_child: Option<&Arc<Mutex<Option<Child>>>>,
    on_chunk: Option<OutputChunkCallback>,
) -> Result<CapturedProcessOutput, String> {
    run_command_captured_inner(
        cmd,
        None,
        timeout,
        retain_bytes,
        kill_bytes,
        cancelled,
        active_child,
        on_chunk,
    )
}

/// Same as `run_command_captured_with_stream`, but feeds `stdin_data` to the
/// child's stdin (and closes it) — used by lifecycle hooks that read their JSON
/// payload from stdin (Issue #437).
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_command_captured_with_stdin(
    cmd: &mut Command,
    stdin_data: &[u8],
    timeout: Duration,
    retain_bytes: usize,
    kill_bytes: usize,
    cancelled: Option<&AtomicBool>,
    active_child: Option<&Arc<Mutex<Option<Child>>>>,
) -> Result<CapturedProcessOutput, String> {
    run_command_captured_inner(
        cmd,
        Some(stdin_data),
        timeout,
        retain_bytes,
        kill_bytes,
        cancelled,
        active_child,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn run_command_captured_inner(
    cmd: &mut Command,
    stdin_data: Option<&[u8]>,
    timeout: Duration,
    retain_bytes: usize,
    kill_bytes: usize,
    cancelled: Option<&AtomicBool>,
    active_child: Option<&Arc<Mutex<Option<Child>>>>,
    on_chunk: Option<OutputChunkCallback>,
) -> Result<CapturedProcessOutput, String> {
    configure_process_group(cmd);
    let mut child = cmd
        .stdin(if stdin_data.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning process: {e}"))?;

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "Failed capturing process stdout".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "Failed capturing process stderr".to_string())?;
    if let (Some(data), Some(mut stdin_pipe)) = (stdin_data, child.stdin.take()) {
        let payload = data.to_vec();
        // Write in the background so a large payload can never deadlock the wait
        // loop; dropping `stdin_pipe` closes the child's stdin when done.
        thread::spawn(move || {
            use std::io::Write;
            let _ = stdin_pipe.write_all(&payload);
            let _ = stdin_pipe.flush();
        });
    }

    let local_slot;
    let slot_ref = match active_child {
        Some(s) => s,
        None => {
            local_slot = Arc::new(Mutex::new(None));
            &local_slot
        }
    };
    {
        let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(child);
    }
    let _clear_guard = ActiveChildClearGuard(slot_ref);

    let overflow = Arc::new(AtomicBool::new(false));
    let stdout_rx = spawn_capped_pipe_reader(
        stdout_pipe,
        retain_bytes,
        kill_bytes,
        Arc::clone(&overflow),
        on_chunk.clone(),
    );
    let stderr_rx = spawn_capped_pipe_reader(
        stderr_pipe,
        retain_bytes,
        kill_bytes,
        Arc::clone(&overflow),
        on_chunk,
    );

    let deadline = Instant::now() + timeout;
    let status_code = loop {
        if cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                kill_process_tree(&mut c);
            }
            return Err("Run cancelled".into());
        }
        if overflow.load(Ordering::Relaxed) {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                kill_process_tree(&mut c);
            }
            return Err(format!(
                "Process output exceeded safety limit ({kill_bytes} bytes) and was terminated"
            ));
        }
        let exited = {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(st)) => {
                        let _ = slot.take();
                        Some(Ok(st.code()))
                    }
                    Ok(None) => None,
                    Err(e) => {
                        kill_process_tree(c);
                        let _ = slot.take();
                        Some(Err(format!("Failed waiting on process: {e}")))
                    }
                },
                None => Some(Err("Process terminated unexpectedly".to_string())),
            }
        };
        if let Some(result) = exited {
            break result?;
        }
        if Instant::now() >= deadline {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                kill_process_tree(&mut c);
            }
            return Err(format!(
                "Process timed out after {:.1}s",
                timeout.as_secs_f64()
            ));
        }
        thread::sleep(Duration::from_millis(20));
    };

    let (stdout, stdout_truncated) = stdout_rx
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();
    let (stderr, stderr_truncated) = stderr_rx
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();

    Ok(CapturedProcessOutput {
        status_code,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
    })
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "verdict", content = "reason", rename_all = "snake_case")]
pub enum PolicyVerdict {
    Allow,
    RequireApproval(String),
    Deny(String),
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PermissionRules {
    pub allow: Vec<String>,
    pub ask: Vec<String>,
    pub deny: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "verdict", content = "reason", rename_all = "snake_case")]
pub enum RuleVerdict {
    AutoAllow,
    Ask(String),
    Deny(String),
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IntentContract {
    pub goal: String,
    pub allowed_paths: Vec<String>,
    pub denied_paths: Vec<String>,
    pub denied_tools: Vec<String>,
    pub denied_command_patterns: Vec<String>,
    pub allow_network: bool,
    pub max_file_writes: Option<usize>,
    #[serde(default)]
    pub permission_rules: PermissionRules,
}

impl Default for IntentContract {
    fn default() -> Self {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        Self {
            goal: String::new(),
            allowed_paths: Vec::new(),
            denied_paths: s(&[
                ".env", ".env.*", ".git/config", ".git/hooks/", ".ssh/", "id_rsa", "id_ed25519",
                "*.pem", "*.key",
            ]),
            denied_tools: Vec::new(),
            denied_command_patterns: s(&[
                "git push --force", "git push -f", "git reset --hard", "rm -rf /", "rm -rf ~",
                "chmod 777", "sudo ",
            ]),
            allow_network: true,
            max_file_writes: None,
            permission_rules: PermissionRules::default(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IntentPolicyConfig {
    pub sandbox_enabled: bool,
    /// Confined sandbox mode used when `sandbox_enabled` is true (Issue #439).
    #[serde(default)]
    pub sandbox_mode: SandboxMode,
    pub allow_network: bool,
    pub max_file_writes: Option<usize>,
    pub denied_paths: Vec<String>,
    pub denied_command_patterns: Vec<String>,
    #[serde(default)]
    pub permission_rules: PermissionRules,
}

impl Default for IntentPolicyConfig {
    fn default() -> Self {
        let c = IntentContract::default();
        Self {
            sandbox_enabled: false,
            sandbox_mode: SandboxMode::WorkspaceWrite,
            allow_network: true,
            max_file_writes: None,
            denied_paths: c.denied_paths,
            denied_command_patterns: c.denied_command_patterns,
            permission_rules: c.permission_rules,
        }
    }
}

impl IntentPolicyConfig {
    pub fn to_contract(&self, goal: String) -> IntentContract {
        IntentContract {
            goal,
            allow_network: self.allow_network,
            max_file_writes: self.max_file_writes,
            denied_paths: self.denied_paths.clone(),
            denied_command_patterns: self.denied_command_patterns.clone(),
            permission_rules: self.permission_rules.clone(),
            ..IntentContract::default()
        }
    }
}

fn intent_policy_path() -> Result<std::path::PathBuf, String> {
    Ok(hive_root()?.join("intent_policy.json"))
}

pub(crate) fn load_intent_policy_internal() -> IntentPolicyConfig {
    let Ok(path) = intent_policy_path() else {
        return IntentPolicyConfig::default();
    };
    read_json_capped(&path, MAX_JSON_BYTES, json!({}))
        .ok()
        .and_then(|v| serde_json::from_value::<IntentPolicyConfig>(v).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn governor_policy_get(lock: State<'_, GovernorLock>) -> Result<IntentPolicyConfig, String> {
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    Ok(load_intent_policy_internal())
}

#[tauri::command]
pub fn governor_policy_set(
    lock: State<'_, GovernorLock>,
    policy: IntentPolicyConfig,
) -> Result<IntentPolicyConfig, String> {
    if policy.denied_paths.len() > 64 || policy.denied_command_patterns.len() > 64 {
        return Err("Too many policy patterns (max 64 each)".into());
    }
    if policy.max_file_writes == Some(0) {
        return Err("maxFileWrites must be at least 1 or unset".into());
    }
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    let value = serde_json::to_value(&policy).map_err(|e| e.to_string())?;
    write_json_atomic(&intent_policy_path()?, &value, MAX_JSON_BYTES)?;
    Ok(policy)
}

fn normalize_rel_path(raw_path: &str) -> String {
    let replaced = raw_path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn path_matches_pattern(raw_path: &str, pattern: &str) -> bool {
    let norm = normalize_rel_path(raw_path);
    let basename = norm.rsplit('/').next().unwrap_or(&norm).to_string();
    if pattern.contains("**") {
        return glob_match_path(&norm, pattern);
    }
    if let Some(ext) = pattern.strip_prefix('*') {
        return basename.ends_with(ext);
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return basename.starts_with(prefix);
    }
    if pattern.ends_with('/') {
        return norm.starts_with(pattern) || norm.contains(&format!("/{pattern}"));
    }
    norm == pattern || basename == pattern || norm.starts_with(&format!("{pattern}/"))
}

fn glob_match_path(path: &str, pattern: &str) -> bool {
    let p_bytes = path.as_bytes();
    let pat_bytes = pattern.as_bytes();
    fn inner(p: &[u8], pat: &[u8]) -> bool {
        if pat.is_empty() {
            return p.is_empty();
        }
        if pat.starts_with(b"**/") {
            let rest = &pat[3..];
            if inner(p, rest) {
                return true;
            }
            for i in 0..p.len() {
                if p[i] == b'/' && inner(&p[i + 1..], rest) {
                    return true;
                }
            }
            return false;
        }
        if pat.starts_with(b"**") {
            let rest = &pat[2..];
            return (0..=p.len()).any(|i| inner(&p[i..], rest));
        }
        if pat[0] == b'*' {
            let rest = &pat[1..];
            let mut i = 0;
            loop {
                if inner(&p[i..], rest) {
                    return true;
                }
                if i == p.len() || p[i] == b'/' {
                    return false;
                }
                i += 1;
            }
        }
        if p.is_empty() {
            return false;
        }
        if pat[0] == b'?' || pat[0] == p[0] {
            return inner(&p[1..], &pat[1..]);
        }
        false
    }
    inner(p_bytes, pat_bytes)
}

fn canonical_rule_tool(raw: &str) -> String {
    match raw.trim() {
        "Bash" => "run_command".to_string(),
        "Read" => "read_file".to_string(),
        "Edit" => "edit_file".to_string(),
        "Write" => "write_file".to_string(),
        "Delete" => "delete_file".to_string(),
        "Move" => "move_file".to_string(),
        "Glob" => "glob_files".to_string(),
        "Grep" => "search_text".to_string(),
        "WebFetch" => "web_fetch".to_string(),
        "WebSearch" => "web_search".to_string(),
        other => other.to_string(),
    }
}

fn parse_rule_expr(expr: &str) -> Option<(String, Option<String>)> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(open) = trimmed.find('(') {
        let close = trimmed.rfind(')')?;
        if close < open {
            return None;
        }
        let tool = canonical_rule_tool(&trimmed[..open]);
        let spec = trimmed[open + 1..close].trim().to_string();
        Some((tool, if spec.is_empty() { None } else { Some(spec) }))
    } else {
        Some((canonical_rule_tool(trimmed), None))
    }
}

fn rule_tool_matches(rule_tool: &str, tool_name: &str) -> bool {
    if rule_tool == tool_name {
        return true;
    }
    if let Some(prefix) = rule_tool.strip_suffix('*') {
        return tool_name.starts_with(prefix);
    }
    false
}

fn command_line_from_args(args: &Value) -> String {
    let bin = ["bin", "command", "cmd"]
        .iter()
        .find_map(|k| args.get(*k).and_then(Value::as_str))
        .unwrap_or("");
    let rest = args
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    format!("{bin} {rest}")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn extract_url_host(url: &str) -> Option<String> {
    let rest = url
        .trim()
        .strip_prefix("https://")
        .or_else(|| url.trim().strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = if let Some(b) = authority.strip_prefix('[') {
        b.split(']').next()?
    } else {
        authority.split(':').next()?
    };
    Some(host.to_ascii_lowercase())
}

fn single_rule_matches(rule: &str, tool_name: &str, args: &Value) -> bool {
    let Some((rule_tool, spec)) = parse_rule_expr(rule) else {
        return false;
    };
    if !rule_tool_matches(&rule_tool, tool_name) {
        return false;
    }
    let Some(spec) = spec else {
        return true;
    };
    match tool_name {
        "run_command" => {
            let cmd = command_line_from_args(args).to_ascii_lowercase();
            let spec_lc = spec.to_ascii_lowercase();
            if let Some(prefix) = spec_lc.strip_suffix(":*") {
                cmd == prefix || cmd.starts_with(&format!("{prefix} "))
            } else if let Some(prefix) = spec_lc.strip_suffix('*') {
                cmd.starts_with(prefix)
            } else {
                cmd == spec_lc || cmd.starts_with(&format!("{spec_lc} "))
            }
        }
        "web_fetch" => {
            if let Some(domain) = spec.strip_prefix("domain:") {
                let target_domain = domain.trim().to_ascii_lowercase();
                if let Some(url) = args.get("url").and_then(Value::as_str) {
                    if let Some(host) = extract_url_host(url) {
                        return host == target_domain
                            || host.ends_with(&format!(".{target_domain}"));
                    }
                }
                false
            } else {
                args.get("url")
                    .and_then(Value::as_str)
                    .is_some_and(|u| u.contains(&spec))
            }
        }
        _ => {
            let paths = ["path", "from", "to", "dir"]
                .iter()
                .filter_map(|k| args.get(*k).and_then(Value::as_str));
            for p in paths {
                if path_matches_pattern(p, &spec) {
                    return true;
                }
            }
            false
        }
    }
}

/// Evaluates Claude Code–style `allow` / `ask` / `deny` permission rules.
/// Precedence: `deny` > `ask` > `allow`.
pub fn evaluate_permission_rules(
    rules: &PermissionRules,
    tool_name: &str,
    args: &Value,
) -> Option<RuleVerdict> {
    if let Some(rule) = rules.deny.iter().find(|r| single_rule_matches(r, tool_name, args)) {
        return Some(RuleVerdict::Deny(format!(
            "Denied by permission rule '{rule}'."
        )));
    }
    if let Some(rule) = rules.ask.iter().find(|r| single_rule_matches(r, tool_name, args)) {
        return Some(RuleVerdict::Ask(format!(
            "Approval required by permission rule '{rule}'."
        )));
    }
    if rules.allow.iter().any(|r| single_rule_matches(r, tool_name, args)) {
        return Some(RuleVerdict::AutoAllow);
    }
    None
}

pub fn evaluate_intent_contract(
    contract: &IntentContract,
    tool_name: &str,
    args: &Value,
    writes_so_far: usize,
) -> PolicyVerdict {
    if contract.denied_tools.iter().any(|t| t == tool_name) {
        return PolicyVerdict::Deny(format!(
            "Tool '{tool_name}' is forbidden by the active intent contract."
        ));
    }
    if !contract.allow_network
        && matches!(
            tool_name,
            "web_search" | "web_fetch" | "browser_tabs" | "browser_snapshot" | "browser_action"
        )
    {
        return PolicyVerdict::Deny("Network tools are disabled by the active intent contract.".into());
    }
    if matches!(
        tool_name,
        "write_file" | "edit_file" | "delete_file" | "move_file" | "create_dir"
    ) {
        for key in ["path", "from", "to"] {
            let Some(p) = args.get(key).and_then(Value::as_str) else {
                continue;
            };
            if let Some(pat) = contract.denied_paths.iter().find(|pat| path_matches_pattern(p, pat)) {
                return PolicyVerdict::Deny(format!(
                    "Path '{p}' is protected by the intent contract ({pat})."
                ));
            }
            if !contract.allowed_paths.is_empty()
                && !contract.allowed_paths.iter().any(|pre| path_matches_pattern(p, pre))
            {
                return PolicyVerdict::Deny(format!(
                    "Path '{p}' is outside the intent contract's allowed paths."
                ));
            }
        }
        if let Some(max) = contract.max_file_writes {
            if writes_so_far >= max {
                return PolicyVerdict::RequireApproval(format!(
                    "Run reached intent contract write limit ({max} file mutations)."
                ));
            }
        }
    }
    if tool_name == "run_command" {
        let bin = ["bin", "command", "cmd"]
            .iter()
            .find_map(|k| args.get(*k).and_then(Value::as_str))
            .unwrap_or("");
        let rest = args
            .get("args")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        let full = format!("{bin} {rest}").to_ascii_lowercase();
        let full = full.split_whitespace().collect::<Vec<_>>().join(" ");
        for pat in &contract.denied_command_patterns {
            let pat_lc = pat.to_ascii_lowercase();
            let pat_trim = pat_lc.trim_end();
            if full.contains(pat_trim) && (full.contains(pat_lc.as_str()) || full.ends_with(pat_trim)) {
                return PolicyVerdict::Deny(format!(
                    "Command matches forbidden pattern '{pat}' in intent contract."
                ));
            }
        }
    }
    PolicyVerdict::Allow
}

pub(crate) fn configure_process_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

pub(crate) fn kill_process_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = crate::util::no_window(Command::new("taskkill"))
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = pid;
    let _ = child.kill();
    let _ = child.wait();
}

// ---------------------------------------------------------------------------
// Kernel-level command sandboxing (Issue #439)
// ---------------------------------------------------------------------------

/// Kernel-level sandbox mode for `run_command` child processes.
///
/// * `read-only` — the command may read anywhere but can only write to `/tmp`
///   (and `/dev/null`); the workspace is mounted read-only.
/// * `workspace-write` — writes are allowed inside the workspace cwd, `/tmp`
///   and `/dev/null`; the rest of the filesystem is read-only.
/// * `danger-full-access` — no sandbox wrapping (the sandbox is disabled).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    ReadOnly,
    #[default]
    WorkspaceWrite,
    DangerFullAccess,
}

impl SandboxMode {
    pub fn as_str(self) -> &'static str {
        match self {
            SandboxMode::ReadOnly => "read-only",
            SandboxMode::WorkspaceWrite => "workspace-write",
            SandboxMode::DangerFullAccess => "danger-full-access",
        }
    }

    /// Accepts the kebab-case names plus common camel/snake spellings.
    pub fn parse(raw: &str) -> Option<Self> {
        let norm = raw.trim().to_ascii_lowercase().replace(['_', ' '], "-");
        match norm.as_str() {
            "read-only" | "readonly" | "ro" => Some(SandboxMode::ReadOnly),
            "workspace-write" | "workspacewrite" | "write" | "workspace" => {
                Some(SandboxMode::WorkspaceWrite)
            }
            "danger-full-access" | "dangerfullaccess" | "full-access" | "full" | "none" | "off" => {
                Some(SandboxMode::DangerFullAccess)
            }
            _ => None,
        }
    }

    /// True for the two confined modes.
    pub fn restricts_writes(self) -> bool {
        !matches!(self, SandboxMode::DangerFullAccess)
    }

    pub fn allows_workspace_writes(self) -> bool {
        matches!(self, SandboxMode::WorkspaceWrite)
    }
}

/// Resolves the effective sandbox mode from the persisted policy plus optional
/// `KOVA_SANDBOX` (legacy on/off switch) and `KOVA_SANDBOX_MODE` env overrides.
///
/// `sandboxEnabled` stays the master switch for persisted policy: disabled
/// policy means `danger-full-access`. `KOVA_SANDBOX=1/true/on` forces the
/// policy's configured mode (default `workspace-write`); `KOVA_SANDBOX_MODE`
/// wins over everything when it parses.
pub(crate) fn resolve_sandbox_mode(
    policy: &IntentPolicyConfig,
    env_enabled: Option<&str>,
    env_mode: Option<&str>,
) -> SandboxMode {
    let mut mode = if policy.sandbox_enabled {
        policy.sandbox_mode
    } else {
        SandboxMode::DangerFullAccess
    };
    if let Some(raw) = env_enabled {
        match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => {
                mode = if policy.sandbox_enabled {
                    policy.sandbox_mode
                } else {
                    SandboxMode::WorkspaceWrite
                };
            }
            "0" | "false" | "no" | "off" => mode = SandboxMode::DangerFullAccess,
            _ => {}
        }
    }
    if let Some(parsed) = env_mode.and_then(SandboxMode::parse) {
        mode = parsed;
    }
    mode
}

pub(crate) fn effective_sandbox_mode(policy: &IntentPolicyConfig) -> SandboxMode {
    let env_enabled = std::env::var("KOVA_SANDBOX").ok();
    let env_mode = std::env::var("KOVA_SANDBOX_MODE").ok();
    resolve_sandbox_mode(policy, env_enabled.as_deref(), env_mode.as_deref())
}

/// What a platform can offer for kernel-level sandboxing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SandboxBackendInfo {
    /// `bwrap` | `landlock` | `seatbelt` | `windows-job-object` | `none`
    pub backend: &'static str,
    pub available: bool,
    /// Whether `allow_network = false` can be enforced by this backend.
    pub network_restrictable: bool,
    pub detail: String,
    pub bwrap: bool,
    pub landlock_abi: Option<u32>,
    pub seatbelt: bool,
}

/// Pure backend selection so it can be unit-tested for every platform on any host.
///
/// Linux: `bwrap` when installed, else the in-process Landlock backend when the
/// kernel exposes it (ABI >= 4 required when network must be restricted).
/// macOS: `sandbox-exec` (Seatbelt). Windows: no filesystem/network backend —
/// only the job-object policy metadata, reported as unavailable.
pub(crate) fn choose_sandbox_backend(
    platform: &str,
    bwrap_available: bool,
    landlock_abi: Option<u32>,
    seatbelt_available: bool,
    needs_network_restriction: bool,
) -> SandboxBackendInfo {
    let none = |detail: String| SandboxBackendInfo {
        backend: "none",
        available: false,
        network_restrictable: false,
        detail,
        bwrap: bwrap_available,
        landlock_abi,
        seatbelt: seatbelt_available,
    };
    match platform {
        "linux" => {
            if bwrap_available {
                SandboxBackendInfo {
                    backend: "bwrap",
                    available: true,
                    network_restrictable: true,
                    detail: "bubblewrap (bwrap) with bind mounts and --unshare-net".to_string(),
                    bwrap: true,
                    landlock_abi,
                    seatbelt: false,
                }
            } else if let Some(abi) = landlock_abi {
                if needs_network_restriction && abi < 4 {
                    none(format!(
                        "bwrap is not installed and Landlock ABI {abi} cannot restrict TCP networking (needs ABI >= 4, Linux >= 6.7); install bubblewrap or allow network"
                    ))
                } else {
                    SandboxBackendInfo {
                        backend: "landlock",
                        available: true,
                        network_restrictable: abi >= 4,
                        detail: format!("Linux Landlock ABI {abi} (in-process, no helper binary)"),
                        bwrap: false,
                        landlock_abi: Some(abi),
                        seatbelt: false,
                    }
                }
            } else {
                none(
                    "no Linux sandbox backend: install bubblewrap (bwrap) or run a kernel with Landlock (>= 5.13)".to_string(),
                )
            }
        }
        "macos" => {
            if seatbelt_available {
                SandboxBackendInfo {
                    backend: "seatbelt",
                    available: true,
                    network_restrictable: true,
                    detail: "macOS Seatbelt (sandbox-exec -p)" .to_string(),
                    bwrap: false,
                    landlock_abi: None,
                    seatbelt: true,
                }
            } else {
                none("no macOS sandbox backend: sandbox-exec (Seatbelt) was not found on PATH".to_string())
            }
        }
        "windows" => none(
            "Windows has no bwrap/Landlock/Seatbelt backend; only the job-object policy metadata is reported, so the command runs without kernel-level filesystem or network confinement".to_string(),
        ),
        _ => none("no OS sandbox backend on this platform".to_string()),
    }
}

#[cfg(target_os = "linux")]
fn landlock_abi_version() -> Option<u32> {
    landlock::abi_version()
}

#[cfg(not(target_os = "linux"))]
fn landlock_abi_version() -> Option<u32> {
    None
}

pub(crate) fn detect_sandbox_backend(needs_network_restriction: bool) -> SandboxBackendInfo {
    choose_sandbox_backend(
        std::env::consts::OS,
        cli_available("bwrap"),
        landlock_abi_version(),
        cli_available("sandbox-exec"),
        needs_network_restriction,
    )
}

/// Paths a Landlock sandbox allows writes under (`/tmp` in both confined modes,
/// the workspace cwd additionally in `workspace-write`, `/dev/null` always).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn landlock_write_roots_for_mode(cwd: &Path, mode: SandboxMode) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if mode.allows_workspace_writes() {
        roots.push(cwd.to_path_buf());
    }
    roots.push(PathBuf::from("/tmp"));
    roots.push(PathBuf::from("/dev/null"));
    roots
}

/// Builds the `bwrap` argument vector for a sandbox mode.
///
/// The root filesystem is bound read-only; `/tmp` is a writable tmpfs;
/// `workspace-write` additionally binds the workspace cwd read-write; `read-only`
/// leaves the workspace read-only. `--unshare-net` is added when networking is
/// disabled.
pub(crate) fn build_bwrap_args_for_mode(
    bin: &str,
    args: &[String],
    cwd: &Path,
    mode: SandboxMode,
    allow_network: bool,
) -> Vec<String> {
    let c = cwd.to_string_lossy().to_string();
    let mut v: Vec<String> = vec!["--unshare-pid".into()];
    if !allow_network {
        v.push("--unshare-net".into());
    }
    v.extend(
        [
            "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--dev", "/dev",
            "--proc", "/proc", "--tmpfs", "/tmp",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    if mode.allows_workspace_writes() {
        v.push("--bind".into());
        v.push(c.clone());
        v.push(c.clone());
    }
    v.push("--chdir".into());
    v.push(c);
    v.push("--".into());
    v.push(bin.to_string());
    v.extend(args.iter().cloned());
    v
}

/// Legacy workspace-write builder kept for existing callers/tests.
#[allow(dead_code)]
pub(crate) fn build_bwrap_args_with_net(
    bin: &str,
    args: &[String],
    cwd: &Path,
    allow_network: bool,
) -> Vec<String> {
    build_bwrap_args_for_mode(bin, args, cwd, SandboxMode::WorkspaceWrite, allow_network)
}

#[cfg(target_os = "linux")]
#[cfg(test)]
pub(crate) fn build_bwrap_args(bin: &str, args: &[String], cwd: &Path) -> Vec<String> {
    build_bwrap_args_for_mode(bin, args, cwd, SandboxMode::WorkspaceWrite, true)
}

/// Builds the macOS Seatbelt profile for a sandbox mode.
///
/// Default allows everything; writes are denied except under `/tmp`,
/// `/private/tmp`, `/dev/null` and (in `workspace-write` only) the workspace
/// cwd. `(deny network*)` is appended when networking is disabled.
pub(crate) fn build_seatbelt_profile_for_mode(
    cwd: &Path,
    mode: SandboxMode,
    allow_network: bool,
) -> String {
    let escaped = cwd
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    let allow_writes = if mode.allows_workspace_writes() {
        format!(
            "(allow file-write* (subpath \"{escaped}\") (subpath \"/tmp\") (subpath \"/private/tmp\") (literal \"/dev/null\"))\n"
        )
    } else {
        "(allow file-write* (subpath \"/tmp\") (subpath \"/private/tmp\") (literal \"/dev/null\"))\n".to_string()
    };
    let mut profile = format!(
        "(version 1)\n(allow default)\n(deny file-write*)\n{allow_writes}"
    );
    if !allow_network {
        profile.push_str("(deny network*)\n");
    }
    profile
}

/// Legacy workspace-write Seatbelt profile kept for existing callers/tests.
#[allow(dead_code)]
pub(crate) fn build_seatbelt_profile(cwd: &Path, allow_network: bool) -> String {
    build_seatbelt_profile_for_mode(cwd, SandboxMode::WorkspaceWrite, allow_network)
}

/// A resolved sandbox plan: what to execute and whether confinement is enforced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SandboxPlan {
    pub mode: SandboxMode,
    pub allow_network: bool,
    /// True when the mode asks for confinement (anything but `danger-full-access`).
    pub requested: bool,
    /// `bwrap` | `landlock` | `seatbelt` | `none`
    pub backend: String,
    /// True when a kernel-level backend will actually confine the child.
    pub enforced: bool,
    pub program: String,
    pub args: Vec<String>,
    /// Seatbelt profile (also included in `args` after `-p`).
    pub profile: Option<String>,
    /// Clear diagnostic when confinement was requested but is unavailable.
    pub fallback_reason: Option<String>,
}

/// Appends the graceful-fallback diagnostic to a command output when the
/// requested sandbox mode could not be enforced (Issue #439).
pub(crate) fn append_sandbox_diagnostic(output: &mut String, plan: &SandboxPlan) {
    if let Some(reason) = plan.fallback_reason.as_deref() {
        output.push_str(&format!("\n[sandbox] {reason}"));
    }
}

/// Pure planner for the sandboxed `run_command` invocation (unit-testable on any
/// host for any platform).
#[allow(clippy::too_many_arguments)]
pub(crate) fn plan_sandbox_command(
    platform: &str,
    mode: SandboxMode,
    allow_network: bool,
    bin: &str,
    args: &[String],
    cwd: &Path,
    bwrap_available: bool,
    landlock_abi: Option<u32>,
    seatbelt_available: bool,
) -> SandboxPlan {
    let plain = |requested: bool, fallback: Option<String>| SandboxPlan {
        mode,
        allow_network,
        requested,
        backend: "none".to_string(),
        enforced: false,
        program: bin.to_string(),
        args: args.to_vec(),
        profile: None,
        fallback_reason: fallback,
    };
    if !mode.restricts_writes() {
        // danger-full-access: nothing requested, nothing enforced.
        return plain(false, None);
    }
    let info = choose_sandbox_backend(
        platform,
        bwrap_available,
        landlock_abi,
        seatbelt_available,
        !allow_network,
    );
    if !info.available {
        return plain(
            true,
            Some(format!(
                "sandbox mode '{}' requested but not enforced: {}",
                mode.as_str(),
                info.detail
            )),
        );
    }
    match info.backend {
        "bwrap" => SandboxPlan {
            mode,
            allow_network,
            requested: true,
            backend: "bwrap".to_string(),
            enforced: true,
            program: "bwrap".to_string(),
            args: build_bwrap_args_for_mode(bin, args, cwd, mode, allow_network),
            profile: None,
            fallback_reason: None,
        },
        "seatbelt" => {
            let profile = build_seatbelt_profile_for_mode(cwd, mode, allow_network);
            let mut a = vec!["-p".to_string(), profile.clone(), bin.to_string()];
            a.extend(args.iter().cloned());
            SandboxPlan {
                mode,
                allow_network,
                requested: true,
                backend: "seatbelt".to_string(),
                enforced: true,
                program: "sandbox-exec".to_string(),
                args: a,
                profile: Some(profile),
                fallback_reason: None,
            }
        }
        "landlock" => SandboxPlan {
            mode,
            allow_network,
            requested: true,
            backend: "landlock".to_string(),
            enforced: true,
            program: bin.to_string(),
            args: args.to_vec(),
            profile: None,
            fallback_reason: None,
        },
        _ => plain(
            true,
            Some(format!(
                "sandbox mode '{}' requested but not enforced: {}",
                mode.as_str(),
                info.detail
            )),
        ),
    }
}

#[cfg(target_os = "linux")]
mod landlock {
    //! Minimal Landlock ABI v1-v5 wrapper (raw syscalls, no external crates).
    //! Restricts filesystem writes to the allowed roots and, on ABI >= 4, TCP
    //! bind/connect when networking is disabled.

    use std::ffi::CString;
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const SYS_LANDLOCK_CREATE_RULESET: i64 = 444;
    const SYS_LANDLOCK_ADD_RULE: i64 = 445;
    const SYS_LANDLOCK_RESTRICT_SELF: i64 = 446;
    const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1;
    const LANDLOCK_RULE_PATH_BENEATH: i64 = 1;
    const PR_SET_NO_NEW_PRIVS: i32 = 38;
    const O_PATH: i32 = 0o10000000;
    const O_CLOEXEC: i32 = 0o2000000;

    const WRITE_FILE: u64 = 1 << 1;
    const REMOVE_DIR: u64 = 1 << 4;
    const REMOVE_FILE: u64 = 1 << 5;
    const MAKE_CHAR: u64 = 1 << 6;
    const MAKE_DIR: u64 = 1 << 7;
    const MAKE_REG: u64 = 1 << 8;
    const MAKE_SOCK: u64 = 1 << 9;
    const MAKE_FIFO: u64 = 1 << 10;
    const MAKE_BLOCK: u64 = 1 << 11;
    const MAKE_SYM: u64 = 1 << 12;
    const REFER: u64 = 1 << 13;
    const TRUNCATE: u64 = 1 << 14;
    const NET_BIND_TCP: u64 = 1 << 0;
    const NET_CONNECT_TCP: u64 = 1 << 1;

    #[repr(C)]
    struct RulesetAttr {
        handled_access_fs: u64,
        handled_access_net: u64,
    }

    #[repr(C, packed)]
    struct PathBeneathAttr {
        allowed_access: u64,
        parent_fd: i32,
    }

    extern "C" {
        fn syscall(num: i64, ...) -> i64;
        fn open(path: *const i8, flags: i32, ...) -> i32;
        fn close(fd: i32) -> i32;
        fn prctl(option: i32, arg2: u64, arg3: u64, arg4: u64, arg5: u64) -> i32;
    }

    pub(super) fn abi_version() -> Option<u32> {
        let r = unsafe {
            syscall(
                SYS_LANDLOCK_CREATE_RULESET,
                std::ptr::null::<RulesetAttr>(),
                0usize,
                LANDLOCK_CREATE_RULESET_VERSION,
            )
        };
        if r > 0 {
            Some(r as u32)
        } else {
            None
        }
    }

    /// Filesystem rights handled by the ruleset for the given ABI.
    fn write_rights(abi: u32) -> u64 {
        let mut rights = WRITE_FILE
            | REMOVE_DIR
            | REMOVE_FILE
            | MAKE_CHAR
            | MAKE_DIR
            | MAKE_REG
            | MAKE_SOCK
            | MAKE_FIFO
            | MAKE_BLOCK
            | MAKE_SYM;
        if abi >= 2 {
            rights |= REFER;
        }
        if abi >= 3 {
            rights |= TRUNCATE;
        }
        rights
    }

    /// Pre-computed, allocation-free state captured by the `pre_exec` closure.
    #[derive(Clone)]
    pub(super) struct Prepared {
        abi: u32,
        allow_network: bool,
        /// (path, allowed_access) — directory roots allow all handled rights,
        /// file roots (e.g. `/dev/null`) only the file-compatible rights.
        roots: Vec<(CString, u64)>,
    }

    pub(super) fn prepare(abi: u32, allow_network: bool, roots: &[&Path]) -> io::Result<Prepared> {
        let dir_rights = write_rights(abi);
        let file_rights = WRITE_FILE | if abi >= 3 { TRUNCATE } else { 0 };
        let mut prepared_roots = Vec::with_capacity(roots.len());
        for root in roots {
            let c = CString::new(root.as_os_str().as_bytes())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "sandbox root contains NUL"))?;
            let allowed = if *root == Path::new("/dev/null") {
                file_rights
            } else {
                dir_rights
            };
            prepared_roots.push((c, allowed));
        }
        Ok(Prepared {
            abi,
            allow_network,
            roots: prepared_roots,
        })
    }

    /// Runs in the forked child before `exec`: only raw syscalls, no allocation.
    pub(super) fn apply(prepared: &Prepared) -> io::Result<()> {
        let rights = write_rights(prepared.abi);
        let restrict_net = !prepared.allow_network && prepared.abi >= 4;
        let attr = RulesetAttr {
            handled_access_fs: rights,
            handled_access_net: if restrict_net {
                NET_BIND_TCP | NET_CONNECT_TCP
            } else {
                0
            },
        };
        let size = if prepared.abi >= 4 {
            std::mem::size_of::<RulesetAttr>()
        } else {
            8
        };
        let fd = unsafe {
            syscall(
                SYS_LANDLOCK_CREATE_RULESET,
                &attr as *const RulesetAttr,
                size,
                0u32,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = fd as i32;
        for (root, allowed_access) in &prepared.roots {
            let pfd = unsafe { open(root.as_ptr(), O_PATH | O_CLOEXEC) };
            if pfd < 0 {
                let err = io::Error::last_os_error();
                // Missing optional roots (e.g. unusual /tmp layouts) are skipped;
                // the workspace cwd is expected to exist and is checked by callers.
                if err.raw_os_error() == Some(2) {
                    continue;
                }
                unsafe { close(fd) };
                return Err(err);
            }
            let rule = PathBeneathAttr {
                allowed_access: *allowed_access,
                parent_fd: pfd,
            };
            let r = unsafe {
                syscall(
                    SYS_LANDLOCK_ADD_RULE,
                    fd as i64,
                    LANDLOCK_RULE_PATH_BENEATH,
                    &rule as *const PathBeneathAttr,
                    0u32,
                )
            };
            let add_err = if r < 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };
            unsafe { close(pfd) };
            if let Some(e) = add_err {
                unsafe { close(fd) };
                return Err(e);
            }
        }
        if unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            let err = io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(err);
        }
        let r = unsafe { syscall(SYS_LANDLOCK_RESTRICT_SELF, fd as i64, 0u32) };
        let restrict_err = if r < 0 {
            Some(io::Error::last_os_error())
        } else {
            None
        };
        unsafe { close(fd) };
        match restrict_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

/// Builds a `Command` confined by the in-process Landlock backend (Linux only).
/// The Landlock ruleset is installed in the forked child via `pre_exec`;
/// failures there surface as a spawn error (fail-closed).
#[cfg(target_os = "linux")]
pub(crate) fn landlock_wrap_command(
    bin: &str,
    args: &[String],
    cwd: &Path,
    mode: SandboxMode,
    allow_network: bool,
) -> Result<Command, String> {
    use std::os::unix::process::CommandExt;
    let abi = landlock::abi_version()
        .ok_or_else(|| "Landlock is not available on this kernel".to_string())?;
    let roots_buf = landlock_write_roots_for_mode(cwd, mode);
    let roots: Vec<&Path> = roots_buf.iter().map(|p| p.as_path()).collect();
    let prepared = landlock::prepare(abi, allow_network, &roots).map_err(|e| e.to_string())?;
    let mut cmd = crate::util::no_window(Command::new(bin));
    cmd.args(args).current_dir(cwd);
    let child_state = prepared.clone();
    unsafe {
        cmd.pre_exec(move || landlock::apply(&child_state));
    }
    Ok(cmd)
}

pub(crate) fn windows_job_object_policy(allow_network: bool) -> Value {
    json!({
        "killOnJobClose": true,
        "maxActiveProcesses": 32,
        "memoryLimitMb": 2048,
        "allowNetwork": allow_network,
    })
}

pub fn sandbox_status_info() -> Value {
    let policy = load_intent_policy_internal();
    let mode = effective_sandbox_mode(&policy);
    let needs_network_restriction = !policy.allow_network && mode.restricts_writes();
    let info = detect_sandbox_backend(needs_network_restriction);
    let env_override = std::env::var("KOVA_SANDBOX")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
        || std::env::var("KOVA_SANDBOX_MODE").is_ok();
    let requested = mode.restricts_writes();
    let mut info_json = json!({
        "platform": std::env::consts::OS,
        "backend": info.backend,
        "available": info.available,
        "networkRestrictable": info.network_restrictable,
        "policyEnabled": policy.sandbox_enabled,
        "mode": mode.as_str(),
        "configuredMode": policy.sandbox_mode.as_str(),
        "allowNetwork": policy.allow_network,
        "envOverride": env_override,
        "landlockAbi": info.landlock_abi,
        "backends": {
            "bwrap": info.bwrap,
            "landlockAbi": info.landlock_abi,
            "seatbelt": info.seatbelt,
        },
        "diagnostic": info.detail,
        "enforced": requested && info.available,
        "fallbackReason": if requested && !info.available {
            Some(format!("sandbox mode '{}' requested but not enforced: {}", mode.as_str(), info.detail))
        } else {
            None
        },
    });
    if cfg!(target_os = "windows") {
        if let Some(obj) = info_json.as_object_mut() {
            obj.insert(
                "windowsPolicy".into(),
                windows_job_object_policy(policy.allow_network),
            );
        }
    }
    info_json
}

#[tauri::command]
pub fn harness_sandbox_status() -> Result<Value, String> {
    Ok(sandbox_status_info())
}

pub fn sandbox_preview_command(bin: &str, args: &[String], cwd: &Path) -> Value {
    let policy = load_intent_policy_internal();
    let mode = effective_sandbox_mode(&policy);
    let plan = plan_sandbox_command(
        std::env::consts::OS,
        mode,
        policy.allow_network,
        bin,
        args,
        cwd,
        cli_available("bwrap"),
        landlock_abi_version(),
        cli_available("sandbox-exec"),
    );
    json!({
        "backend": plan.backend,
        "program": plan.program,
        "args": plan.args,
        "profile": plan.profile,
        "mode": plan.mode.as_str(),
        "requested": plan.requested,
        "enforced": plan.enforced,
        "allowNetwork": plan.allow_network,
        "policyEnabled": policy.sandbox_enabled,
        "fallbackReason": plan.fallback_reason,
    })
}

#[tauri::command]
pub fn harness_sandbox_preview(
    bin: String,
    args: Vec<String>,
    cwd: String,
) -> Result<Value, String> {
    let clean_bin = bin.trim();
    if clean_bin.is_empty() {
        return Err("Command binary cannot be empty".into());
    }
    Ok(sandbox_preview_command(
        clean_bin,
        &args,
        Path::new(cwd.trim()),
    ))
}

/// Wraps a command using the resolved policy/env sandbox mode and returns the
/// command plus the plan (backend, mode, fallback diagnostic).
pub(crate) fn wrap_command_in_sandbox_mode(
    bin: &str,
    args: &[String],
    cwd: &Path,
    mode: SandboxMode,
    allow_network: bool,
) -> (Command, SandboxPlan) {
    let bwrap = cli_available("bwrap");
    let abi = landlock_abi_version();
    let seatbelt = cli_available("sandbox-exec");
    let plan = plan_sandbox_command(
        std::env::consts::OS,
        mode,
        allow_network,
        bin,
        args,
        cwd,
        bwrap,
        abi,
        seatbelt,
    );
    #[cfg(target_os = "linux")]
    if plan.enforced && plan.backend == "landlock" {
        match landlock_wrap_command(bin, args, cwd, mode, allow_network) {
            Ok(cmd) => return (cmd, plan),
            Err(e) => {
                // Landlock was detected but could not be prepared: fall back with a
                // clear diagnostic instead of silently running unsandboxed.
                let mut fallback = plan;
                fallback.enforced = false;
                fallback.backend = "none".to_string();
                fallback.program = bin.to_string();
                fallback.args = args.to_vec();
                fallback.fallback_reason = Some(format!(
                    "sandbox mode '{}' requested but not enforced: Landlock setup failed: {e}",
                    mode.as_str()
                ));
                let mut c = crate::util::no_window(Command::new(bin));
                c.args(args).current_dir(cwd);
                return (c, fallback);
            }
        }
    }
    if plan.enforced {
        let mut c = crate::util::no_window(Command::new(&plan.program));
        c.args(&plan.args).current_dir(cwd);
        (c, plan)
    } else {
        let mut c = crate::util::no_window(Command::new(bin));
        c.args(args).current_dir(cwd);
        (c, plan)
    }
}

/// Legacy wrapper: `enabled` acts like `KOVA_SANDBOX=1` on top of the persisted
/// policy; networking follows the policy's `allowNetwork`.
#[allow(dead_code)]
pub(crate) fn wrap_command_in_sandbox(
    bin: &str,
    args: &[String],
    cwd: &Path,
    enabled: bool,
) -> Command {
    let policy = load_intent_policy_internal();
    let mode = resolve_sandbox_mode(
        &policy,
        if enabled { Some("1") } else { None },
        None,
    );
    wrap_command_in_sandbox_mode(bin, args, cwd, mode, policy.allow_network).0
}

fn cli_available(bin: &str) -> bool {
    let mut cmd = crate::util::no_window(Command::new(bin));
    cmd.arg("--version");
    run_command_captured_with_timeout(
        &mut cmd,
        CLI_PROBE_TIMEOUT,
        CLI_PROBE_MAX_BYTES,
        CLI_PROBE_MAX_BYTES * 8,
        None,
        None,
    )
    .is_ok()
}

// ---------------------------------------------------------------------------
// Contrastive Propose -> Probe -> Compose (inspired by google-research/harness2)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CandidateProbe {
    pub id: String,
    pub pass_rate_pct: f32,
    pub duration_ms: u64,
    pub cost_usd: f64,
    #[serde(default)]
    pub note: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ContrastiveDecision {
    pub winner_id: Option<String>,
    pub improved: bool,
    pub pass_rate_delta_pct: f32,
    pub cost_delta_usd: f64,
    pub reason: String,
}

/// Keeps a candidate ONLY when it strictly beats baseline pass rate (or ties
/// pass rate at meaningfully lower cost/duration). Regressions are always rejected.
#[tauri::command]
pub fn harness_contrastive_select(
    baseline: CandidateProbe,
    candidates: Vec<CandidateProbe>,
) -> ContrastiveDecision {
    let mut best: Option<&CandidateProbe> = None;
    for c in &candidates {
        if !c.pass_rate_pct.is_finite() || !c.cost_usd.is_finite() {
            continue;
        }
        let strictly_higher_pass = c.pass_rate_pct > baseline.pass_rate_pct + 0.01;
        let same_pass_cheaper = (c.pass_rate_pct - baseline.pass_rate_pct).abs() <= 0.01
            && (c.cost_usd + 1e-6 < baseline.cost_usd
                || ((c.cost_usd - baseline.cost_usd).abs() <= 1e-6
                    && c.duration_ms < baseline.duration_ms));
        if !strictly_higher_pass && !same_pass_cheaper {
            continue;
        }
        let replace = match best {
            None => true,
            Some(cur) => {
                c.pass_rate_pct > cur.pass_rate_pct + 0.01
                    || ((c.pass_rate_pct - cur.pass_rate_pct).abs() <= 0.01
                        && (c.cost_usd + 1e-6 < cur.cost_usd
                            || ((c.cost_usd - cur.cost_usd).abs() <= 1e-6
                                && c.duration_ms < cur.duration_ms)))
            }
        };
        if replace {
            best = Some(c);
        }
    }

    match best {
        Some(w) => ContrastiveDecision {
            winner_id: Some(w.id.clone()),
            improved: true,
            pass_rate_delta_pct: w.pass_rate_pct - baseline.pass_rate_pct,
            cost_delta_usd: w.cost_usd - baseline.cost_usd,
            reason: format!(
                "selected '{}' (pass delta {:+.1}%, cost delta {:+.4} USD)",
                w.id,
                w.pass_rate_pct - baseline.pass_rate_pct,
                w.cost_usd - baseline.cost_usd
            ),
        },
        None => ContrastiveDecision {
            winner_id: None,
            improved: false,
            pass_rate_delta_pct: 0.0,
            cost_delta_usd: 0.0,
            reason: "no candidate beat baseline; keeping baseline".to_string(),
        },
    }
}

#[tauri::command]
pub async fn harness_cli_status() -> Result<Vec<CliStatus>, String> {
    crate::util::run_blocking(|| Ok(harness_cli_status_blocking())).await
}

fn harness_cli_status_blocking() -> Vec<CliStatus> {
    ["claude", "codex", "gemini", "opencode", "ollama", "git", "cargo", "node", "python3"]
        .into_iter()
        .map(|name| CliStatus {
            name,
            available: cli_available(name),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn intent_policy_config_converts_to_contract_and_preserves_defaults() {
        let d = IntentPolicyConfig::default();
        assert!(!d.sandbox_enabled && d.allow_network && d.max_file_writes.is_none());
        let c = d.to_contract("g".into());
        assert_eq!(c, IntentContract { goal: "g".into(), ..IntentContract::default() });
        let p = IntentPolicyConfig { allow_network: false, max_file_writes: Some(3), ..IntentPolicyConfig::default() };
        let c = p.to_contract("x".into());
        assert!(!c.allow_network && c.max_file_writes == Some(3));
        let v: IntentPolicyConfig = serde_json::from_value(serde_json::to_value(&p).unwrap()).unwrap();
        assert_eq!(v, p);
    }

    #[test]
    fn intent_contract_blocks_sensitive_paths_and_dangerous_commands() {
        let c = IntentContract::default();
        let deny = |t: &str, a: Value| matches!(evaluate_intent_contract(&c, t, &a, 0), PolicyVerdict::Deny(_));
        assert!(deny("write_file", json!({"path": ".env"})));
        assert!(deny("write_file", json!({"path": "app/.env.local"})));
        assert!(deny("edit_file", json!({"path": ".ssh/id_rsa"})));
        assert!(deny("write_file", json!({"path": "certs/server.pem"})));
        assert!(!deny("write_file", json!({"path": "src/main.rs"})));
        assert!(deny("run_command", json!({"bin": "git", "args": ["push", "--force"]})));
        assert!(deny("run_command", json!({"bin": "git push -f origin main"})));
        assert!(deny("run_command", json!({"bin": "rm", "args": ["-rf", "/"]})));
        assert!(!deny("run_command", json!({"bin": "git", "args": ["status"]})));
        let net = IntentContract { allow_network: false, ..IntentContract::default() };
        assert!(matches!(evaluate_intent_contract(&net, "web_fetch", &json!({}), 0), PolicyVerdict::Deny(_)));
        let scoped = IntentContract { allowed_paths: vec!["src/".into()], ..IntentContract::default() };
        assert_eq!(evaluate_intent_contract(&scoped, "write_file", &json!({"path": "src/a.rs"}), 0), PolicyVerdict::Allow);
        assert!(matches!(evaluate_intent_contract(&scoped, "write_file", &json!({"path": "docs/a.md"}), 0), PolicyVerdict::Deny(_)));
        let lim = IntentContract { max_file_writes: Some(2), ..IntentContract::default() };
        assert!(matches!(evaluate_intent_contract(&lim, "write_file", &json!({"path": "a"}), 2), PolicyVerdict::RequireApproval(_)));
        assert_eq!(evaluate_intent_contract(&lim, "write_file", &json!({"path": "a"}), 1), PolicyVerdict::Allow);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bwrap_sandbox_args_isolate_root_and_bind_repo_cwd() {
        let v = build_bwrap_args("ls", &["-la".to_string()], Path::new("/work/repo"));
        let j = v.join(" ");
        assert!(j.contains("--unshare-pid --die-with-parent"));
        assert!(j.contains("--ro-bind / /"));
        assert!(j.contains("--bind /work/repo /work/repo"));
        assert!(j.ends_with("-- ls -la"));
    }

    #[cfg(unix)]
    #[test]
    fn process_tree_kill_cleans_up_spawned_child_on_timeout() {
        let mut cmd = Command::new("sleep");
        cmd.arg("30");
        let start = Instant::now();
        let err = run_command_captured_with_timeout(&mut cmd, Duration::from_millis(200), 1024, 4096, None, None).err().expect("timeout");
        assert!(err.contains("timed out"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    use super::*;

    #[test]
    fn circuit_breaker_trips_cools_down_and_recovers() {
        let (b1, ev1) = apply_outcome(None, "a1", false, 2, 10_000, 1_000);
        assert_eq!(b1.state, BreakerState::Closed);
        assert_eq!(b1.consecutive_failures, 1);
        assert_eq!(ev1, None);

        let (b2, ev2) = apply_outcome(Some(b1), "a1", false, 2, 10_000, 2_000);
        assert_eq!(b2.state, BreakerState::Open);
        assert_eq!(ev2, Some("breaker_tripped"));
        assert_eq!(eval_effective_state(&b2, 5_000), BreakerState::Open);
        assert_eq!(eval_effective_state(&b2, 12_001), BreakerState::HalfOpen);

        let (b3, ev3) = apply_outcome(Some(b2), "a1", true, 2, 10_000, 12_500);
        assert_eq!(b3.state, BreakerState::Closed);
        assert_eq!(b3.consecutive_failures, 0);
        assert_eq!(ev3, Some("breaker_recovered"));
    }

    #[test]
    fn reflection_filter_matches_domain_and_query() {
        let entries = vec![
            ReflectionEntry {
                id: "1".into(),
                task_id: "t1".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "win".into(),
                lesson: "Check git stash create exit status before falling back".into(),
                created_at: 1,
            },
            ReflectionEntry {
                id: "2".into(),
                task_id: "t2".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "win".into(),
                lesson: "Unrelated note about css padding".into(),
                created_at: 2,
            },
        ];
        let mut entries = entries;
        entries.push(ReflectionEntry {
            id: "3".into(),
            task_id: "t3".into(),
            agent_id: "a".into(),
            domain: "git".into(),
            outcome: "win".into(),
            lesson: "Check git stash create exit status before falling back".into(),
            created_at: 3,
        });
        let hits = filter_reflections(entries, Some("stash exit"), Some("rust"), 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
    }

    #[test]
    fn contrastive_select_rejects_regressions_and_picks_best_improvement() {
        let base = CandidateProbe {
            id: "base".into(),
            pass_rate_pct: 80.0,
            duration_ms: 1000,
            cost_usd: 0.20,
            note: String::new(),
        };
        let regress = CandidateProbe {
            id: "regress".into(),
            pass_rate_pct: 70.0,
            duration_ms: 200,
            cost_usd: 0.05,
            note: String::new(),
        };
        let better = CandidateProbe {
            id: "better".into(),
            pass_rate_pct: 90.0,
            duration_ms: 1200,
            cost_usd: 0.25,
            note: String::new(),
        };
        let dec = harness_contrastive_select(base.clone(), vec![regress.clone(), better]);
        assert!(dec.improved);
        assert_eq!(dec.winner_id.as_deref(), Some("better"));

        let no_win = harness_contrastive_select(base, vec![regress]);
        assert!(!no_win.improved);
        assert_eq!(no_win.winner_id, None);
    }

    #[test]
    fn reflection_filter_ranks_multi_token_matches_by_relevance() {
        let list = vec![
            ReflectionEntry {
                id: "1".into(),
                task_id: "t1".into(),
                agent_id: "a".into(),
                domain: "git".into(),
                outcome: "fixed".into(),
                lesson: "Use %(refname) instead of %(refname:short) for custom refs".into(),
                created_at: 1,
            },
            ReflectionEntry {
                id: "2".into(),
                task_id: "t2".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "fixed".into(),
                lesson: "Pass secret-tool password via stdin".into(),
                created_at: 2,
            },
        ];
        let hits = filter_reflections(list, Some("refname"), Some("git"), 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
    }

    #[test]
    fn corrupt_json_shapes_fail_loudly_instead_of_resetting() {
        let path = Path::new("state.json");

        // Valid JSON, wrong root type: must error, never become empty defaults.
        for wrong in [json!([]), json!("oops"), json!(42), json!(null)] {
            assert!(parse_breakers_value(&wrong, path).is_err(), "breakers accepted {wrong}");
            assert!(parse_reflections_value(&wrong, path).is_err(), "reflections accepted {wrong}");
            assert!(parse_budget_values(&wrong, path).is_err(), "budgets accepted {wrong}");
        }

        // Present file with the wrapper key missing must error too.
        assert!(parse_breakers_value(&json!({}), path).is_err());
        assert!(parse_reflections_value(&json!({}), path).is_err());

        // Wrong field/container types inside a valid object must error.
        assert!(parse_breakers_value(&json!({ "breakers": [] }), path).is_err());
        assert!(parse_reflections_value(&json!({ "reflections": {} }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxTurns": "many" }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxMinutes": [] }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxCostUsd": {} }), path).is_err());

        // Well-formed state still parses; missing budget fields keep defaults.
        assert!(parse_breakers_value(&json!({ "breakers": {} }), path).is_ok());
        assert!(parse_reflections_value(&json!({ "reflections": [] }), path).is_ok());
        assert_eq!(
            parse_budget_values(&json!({}), path).unwrap(),
            (500, 1440.0, 1000.0)
        );
        assert_eq!(
            parse_budget_values(
                &json!({ "maxTurns": 9, "maxMinutes": 12, "maxCostUsd": 2.5 }),
                path
            )
            .unwrap(),
            (9, 12.0, 2.5)
        );
    }

    #[test]
    fn budget_check_returns_ok_warn_and_exceeded() {
        let ok = evaluate_budget(40, 30.0, 5.0, 10, 5.0, 1.0);
        assert!(ok.allowed);
        assert_eq!(ok.status, "ok");

        let warn = evaluate_budget(40, 30.0, 5.0, 35, 5.0, 1.0);
        assert!(warn.allowed);
        assert_eq!(warn.status, "warn");

        let over = evaluate_budget(40, 30.0, 5.0, 40, 5.0, 1.0);
        assert!(!over.allowed);
        assert_eq!(over.status, "exceeded");
    }
}

#[cfg(test)]
mod spam_tests {
    use super::*;

    #[test]
    fn breaker_spam_cannot_skip_cooldown_or_get_stuck() {
        // Trip the breaker with 3 consecutive failures.
        let (b0, _) = apply_outcome(None, "spam", false, 3, 5_000, 1_000);
        let (b1, _) = apply_outcome(Some(b0), "spam", false, 3, 5_000, 2_000);
        let (b2, ev2) = apply_outcome(Some(b1), "spam", false, 3, 5_000, 3_000);
        assert_eq!(b2.state, BreakerState::Open);
        assert_eq!(ev2, Some("breaker_tripped"));
        let opened = b2.opened_at_ms.unwrap();

        // Spam alternating successes/failures during the cooldown window:
        // a pre-cooldown success must NOT recover the breaker.
        let mut b = b2;
        for i in 0..1_000u64 {
            let now = 4_000 + i; // still < opened + cooldown (8_000)
            let (next, ev) = apply_outcome(Some(b), "spam", i % 2 == 0, 3, 5_000, now);
            assert!(matches!(
                next.state,
                BreakerState::Closed | BreakerState::Open | BreakerState::HalfOpen
            ));
            assert_eq!(
                next.opened_at_ms.is_some(),
                matches!(next.state, BreakerState::Open),
                "opened_at_ms must be Some iff Open"
            );
            if i % 2 == 0 {
                assert_eq!(next.state, BreakerState::Open, "pre-cooldown success closed breaker");
                assert_eq!(ev, None, "pre-cooldown success emitted recovery");
            }
            b = next;
        }

        let last_opened = b.opened_at_ms.expect("still open before recovery");
        assert_eq!(last_opened, opened, "failures during cooldown must not reset opened_at_ms");
        let (b3, ev3) = apply_outcome(Some(b), "spam", true, 3, 5_000, last_opened + 5_000);
        assert_eq!(b3.state, BreakerState::Closed);
        assert_eq!(b3.consecutive_failures, 0);
        assert_eq!(ev3, Some("breaker_recovered"));
        assert_eq!(b3.opened_at_ms, None);

        // Long alternating spam: invariants hold every step, never stuck Open.
        let mut b = b3;
        for i in 0..10_000u64 {
            let now = 100_000 + i * 2;
            let (next, _) = apply_outcome(Some(b), "spam", i % 2 == 0, 3, 5_000, now);
            assert!(matches!(
                next.state,
                BreakerState::Closed | BreakerState::Open | BreakerState::HalfOpen
            ));
            assert!(next.consecutive_failures <= 3, "failures leaked: {}", next.consecutive_failures);
            assert_eq!(
                next.opened_at_ms.is_some(),
                matches!(next.state, BreakerState::Open)
            );
            b = next;
        }
        assert_ne!(b.state, BreakerState::Open, "stuck open after cooldown + success");
    }

    #[test]
    fn bm25_hits_10_of_10_committed_reflection_benchmark_cases() {
        // Issue #104: end-to-end Rust parity against evals/reflection_cases.json.
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../evals/reflection_cases.json");
        let raw = std::fs::read_to_string(&path).expect("read reflection_cases.json");
        let doc: serde_json::Value = serde_json::from_str(&raw).expect("parse reflection_cases.json");
        let cases = doc
            .get("cases")
            .and_then(|v| v.as_array())
            .expect("cases array");
        assert_eq!(cases.len(), 10, "expected 10 benchmark cases");

        let mut hits = 0usize;
        for case in cases {
            let cid = case["id"].as_str().unwrap_or("?");
            let domain = case["domain"].as_str().unwrap();
            let query = case["query"].as_str().unwrap();
            let expected = case["expectedLessonId"].as_str().unwrap();
            let corpus: Vec<ReflectionEntry> =
                serde_json::from_value(case["reflections"].clone()).expect("parse reflections");
            let ranked = filter_reflections(corpus, Some(query), Some(domain), 5);
            let top_id = ranked.first().map(|r| r.id.as_str());
            assert_eq!(top_id, Some(expected), "case {cid} top-1 mismatch");
            hits += 1;
        }
        assert_eq!(hits, 10);
    }

    #[test]
    fn breaker_canonical_id_open_without_timestamp_and_half_open_lease() {
        // Mixed-case canonicalization
        let (b, _) = apply_outcome(None, "OpenAI", false, 1, 10_000, 1_000);
        assert_eq!(b.agent_id, "openai");
        assert_eq!(b.state, BreakerState::Open);
        assert_eq!(b.opened_at_ms, Some(1_000));

        // Failure while already Open must NOT extend opened_at_ms or exceed max_failures
        let (b_again, ev_again) = apply_outcome(Some(b.clone()), "OPENAI", false, 5, 60_000, 5_000);
        assert_eq!(ev_again, None);
        assert_eq!(b_again.opened_at_ms, Some(1_000));
        assert_eq!(b_again.max_failures, 1);
        assert_eq!(b_again.cooldown_ms, 10_000);
        assert_eq!(b_again.consecutive_failures, 1);

        // Open + opened_at_ms: None behaves identically in eval_effective_state and cooldown calc
        let legacy = AgentBreaker {
            agent_id: "anthropic".into(),
            state: BreakerState::Open,
            consecutive_failures: 3,
            max_failures: 3,
            opened_at_ms: None,
            cooldown_ms: 10_000,
            updated_at_ms: 2_000,
        };
        let mut map = BTreeMap::new();
        map.insert("Anthropic".to_string(), legacy);
        let (eff_during, cd_during) = eval_cooldown_secs_from_map(&map, "anthropic", 5_000).unwrap();
        assert_eq!(eff_during, BreakerState::Open);
        assert_eq!(cd_during, Some(7));
        let (eff_after, cd_after) = eval_cooldown_secs_from_map(&map, "anthropic", 12_000).unwrap();
        assert_eq!(eff_after, BreakerState::HalfOpen);
        assert_eq!(cd_after, None);

        // Single-probe HalfOpen lease blocks second concurrent caller until expiry or release
        let mut leases = BTreeMap::new();
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 12_000, 30_000), None);
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 15_000, 30_000), Some(27));
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 42_000, 30_000), None);
    }

    #[test]
    fn cli_timeout_and_byte_cap_kill_runaway_process() {
        #[cfg(unix)]
        {
            let mut slow = Command::new("sleep");
            slow.arg("10");
            let err = run_command_captured_with_timeout(
                &mut slow,
                Duration::from_millis(120),
                1024,
                4096,
                None,
                None,
            )
            .err()
            .expect("expected timeout error");
            assert!(err.contains("timed out"), "got: {err}");

            let mut noisy = Command::new("sh");
            noisy.args(["-c", "while true; do printf '0123456789abcdef'; done"]);
            let cap_err = run_command_captured_with_timeout(
                &mut noisy,
                Duration::from_secs(2),
                128,
                2048,
                None,
                None,
            )
            .err()
            .expect("expected byte cap error");
            assert!(cap_err.contains("safety limit"), "got: {cap_err}");

            let cancelled = AtomicBool::new(true);
            let mut cancelled_cmd = Command::new("sleep");
            cancelled_cmd.arg("10");
            let cancel_err = run_command_captured_with_timeout(
                &mut cancelled_cmd,
                Duration::from_secs(2),
                128,
                4096,
                Some(&cancelled),
                None,
            )
            .err()
            .expect("expected cancel error");
            assert!(cancel_err.contains("cancelled"), "got: {cancel_err}");
        }
    }

    #[test]
    fn breaker_file_lock_serializes_concurrent_updates() {
        let counter = Arc::new(Mutex::new(0usize));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let c = Arc::clone(&counter);
                thread::spawn(move || {
                    for _ in 0..50 {
                        let _g = breaker_file_lock();
                        let mut v = c.lock().unwrap();
                        let cur = *v;
                        thread::yield_now();
                        *v = cur + 1;
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(*counter.lock().unwrap(), 400);
    }

    #[cfg(unix)]
    #[test]
    fn streaming_command_emits_chunks_incrementally() {
        let chunks = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&chunks);
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo chunk1; echo chunk2"]);
        let out = run_command_captured_with_stream(
            &mut cmd,
            Duration::from_secs(5),
            4096,
            16384,
            None,
            None,
            Some(Arc::new(move |s| {
                sink.lock().unwrap().push_str(s);
            })),
        )
        .expect("streaming command");
        assert_eq!(out.status_code, Some(0));
        let streamed = chunks.lock().unwrap().clone();
        assert!(streamed.contains("chunk1"), "streamed: {streamed}");
        assert!(streamed.contains("chunk2"), "streamed: {streamed}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bwrap_sandbox_executes_in_cwd_and_blocks_writes_outside_cwd() {
        use std::fs;
        if !cli_available("bwrap") {
            return;
        }
        let sandbox_dir =
            std::env::temp_dir().join(format!("kova-bwrap-cwd-{}", std::process::id()));
        let outside_file =
            std::env::temp_dir().join(format!("kova-bwrap-outside-{}.txt", std::process::id()));
        let _ = fs::remove_dir_all(&sandbox_dir);
        fs::create_dir_all(&sandbox_dir).unwrap();
        fs::write(&outside_file, "untouched").unwrap();

        let mut cmd = wrap_command_in_sandbox(
            "sh",
            &[
                "-c".into(),
                "pwd && echo ok > inside.txt && cat inside.txt".into(),
            ],
            &sandbox_dir,
            true,
        );
        let out = run_command_captured_with_timeout(
            &mut cmd,
            Duration::from_secs(5),
            4096,
            16384,
            None,
            None,
        )
        .expect("bwrap execution");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if out.status_code != Some(0)
            && (stderr.contains("Operation not permitted")
                || stderr.contains("uid map")
                || (stderr.contains("bwrap:") && stderr.contains("Permission denied")))
        {
            let _ = fs::remove_dir_all(&sandbox_dir);
            let _ = fs::remove_file(&outside_file);
            return;
        }
        assert_eq!(out.status_code, Some(0), "stderr: {stderr}");
        assert!(
            stdout.contains(&sandbox_dir.to_string_lossy().to_string()),
            "stdout: {stdout}"
        );
        assert!(stdout.contains("ok"), "stdout: {stdout}");
        assert_eq!(
            fs::read_to_string(sandbox_dir.join("inside.txt"))
                .unwrap()
                .trim(),
            "ok"
        );

        let mut ro_cmd = wrap_command_in_sandbox(
            "sh",
            &["-c".into(), "echo escaped > /kova-ro-check".into()],
            &sandbox_dir,
            true,
        );
        let ro_out = run_command_captured_with_timeout(
            &mut ro_cmd,
            Duration::from_secs(5),
            4096,
            16384,
            None,
            None,
        )
        .expect("bwrap ro probe");
        assert_ne!(ro_out.status_code, Some(0), "write to read-only rootfs must fail");

        let mut out_cmd = wrap_command_in_sandbox(
            "sh",
            &[
                "-c".into(),
                format!("echo escaped > '{}'", outside_file.to_string_lossy()),
            ],
            &sandbox_dir,
            true,
        );
        let _ = run_command_captured_with_timeout(
            &mut out_cmd,
            Duration::from_secs(5),
            4096,
            16384,
            None,
            None,
        );
        assert_eq!(
            fs::read_to_string(&outside_file).unwrap(),
            "untouched",
            "host file outside sandbox cwd must remain untouched"
        );

        let _ = fs::remove_dir_all(&sandbox_dir);
        let _ = fs::remove_file(&outside_file);
    }

    #[test]
    fn seatbelt_profile_and_sandbox_status_work() {
        let no_net = build_seatbelt_profile(Path::new("/work/repo"), false);
        assert!(no_net.contains("(deny file-write*)"));
        assert!(no_net.contains("(subpath \"/work/repo\")"));
        assert!(no_net.contains("(deny network*)"));

        let with_net = build_seatbelt_profile(Path::new("/work/repo"), true);
        assert!(with_net.contains("(deny file-write*)"));
        assert!(!with_net.contains("(deny network*)"));

        let status = sandbox_status_info();
        assert!(status.get("platform").is_some());
        assert!(status.get("backend").is_some());
        assert!(status.get("available").is_some());
        assert!(status.get("policyEnabled").is_some());
        assert!(status.get("allowNetwork").is_some());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bwrap_unshare_net_toggles_with_allow_network() {
        let isolated = build_bwrap_args_with_net("ls", &[], Path::new("/work/repo"), false);
        assert!(isolated.contains(&"--unshare-net".to_string()));
        let networked = build_bwrap_args_with_net("ls", &[], Path::new("/work/repo"), true);
        assert!(!networked.contains(&"--unshare-net".to_string()));
    }

    #[test]
    fn windows_job_object_policy_enforces_limits_and_network_flag() {
        let locked = windows_job_object_policy(false);
        assert_eq!(locked["killOnJobClose"], true);
        assert_eq!(locked["maxActiveProcesses"], 32);
        assert_eq!(locked["allowNetwork"], false);
        let open = windows_job_object_policy(true);
        assert_eq!(open["allowNetwork"], true);
    }

    #[test]
    fn sandbox_preview_command_returns_backend_and_args() {
        let preview = sandbox_preview_command("cargo", &["test".into()], Path::new("/work/repo"));
        assert!(preview.get("backend").is_some());
        assert!(preview.get("program").is_some());
        assert!(preview.get("allowNetwork").is_some());
    }

    #[test]
    fn sandbox_mode_parse_resolve_and_policy_defaults() {
        assert_eq!(SandboxMode::default(), SandboxMode::WorkspaceWrite);
        assert_eq!(SandboxMode::parse("read-only"), Some(SandboxMode::ReadOnly));
        assert_eq!(SandboxMode::parse("READ_ONLY"), Some(SandboxMode::ReadOnly));
        assert_eq!(SandboxMode::parse("workspace-write"), Some(SandboxMode::WorkspaceWrite));
        assert_eq!(SandboxMode::parse("workspaceWrite"), Some(SandboxMode::WorkspaceWrite));
        assert_eq!(SandboxMode::parse("danger-full-access"), Some(SandboxMode::DangerFullAccess));
        assert_eq!(SandboxMode::parse("full-access"), Some(SandboxMode::DangerFullAccess));
        assert_eq!(SandboxMode::parse("nonsense"), None);
        assert_eq!(SandboxMode::ReadOnly.as_str(), "read-only");
        assert_eq!(SandboxMode::WorkspaceWrite.as_str(), "workspace-write");
        assert_eq!(SandboxMode::DangerFullAccess.as_str(), "danger-full-access");
        assert!(SandboxMode::ReadOnly.restricts_writes() && !SandboxMode::ReadOnly.allows_workspace_writes());
        assert!(SandboxMode::WorkspaceWrite.restricts_writes() && SandboxMode::WorkspaceWrite.allows_workspace_writes());
        assert!(!SandboxMode::DangerFullAccess.restricts_writes());

        // serde kebab-case + backward-compatible policy JSON without sandboxMode.
        assert_eq!(serde_json::to_value(SandboxMode::ReadOnly).unwrap(), json!("read-only"));
        assert_eq!(serde_json::to_value(SandboxMode::DangerFullAccess).unwrap(), json!("danger-full-access"));
        let old_json = json!({
            "sandboxEnabled": true, "allowNetwork": false, "maxFileWrites": null,
            "deniedPaths": [], "deniedCommandPatterns": []
        });
        let old_cfg: IntentPolicyConfig = serde_json::from_value(old_json).unwrap();
        assert!(old_cfg.sandbox_enabled);
        assert_eq!(old_cfg.sandbox_mode, SandboxMode::WorkspaceWrite, "old configs keep workspace-write");
        let new_cfg: IntentPolicyConfig = serde_json::from_value(json!({
            "sandboxEnabled": true, "sandboxMode": "read-only", "allowNetwork": false,
            "maxFileWrites": null, "deniedPaths": [], "deniedCommandPatterns": []
        }))
        .unwrap();
        assert_eq!(new_cfg.sandbox_mode, SandboxMode::ReadOnly);

        // Effective mode resolution: persisted policy + env overrides.
        let d = IntentPolicyConfig::default();
        assert!(!d.sandbox_enabled);
        assert_eq!(resolve_sandbox_mode(&d, None, None), SandboxMode::DangerFullAccess);
        assert_eq!(resolve_sandbox_mode(&d, Some("1"), None), SandboxMode::WorkspaceWrite);
        assert_eq!(resolve_sandbox_mode(&d, Some("true"), Some("read-only")), SandboxMode::ReadOnly);
        let enabled_ro = IntentPolicyConfig { sandbox_enabled: true, sandbox_mode: SandboxMode::ReadOnly, ..IntentPolicyConfig::default() };
        assert_eq!(resolve_sandbox_mode(&enabled_ro, None, None), SandboxMode::ReadOnly);
        assert_eq!(resolve_sandbox_mode(&enabled_ro, Some("0"), None), SandboxMode::DangerFullAccess, "KOVA_SANDBOX=0 disables");
        assert_eq!(resolve_sandbox_mode(&enabled_ro, None, Some("workspace-write")), SandboxMode::WorkspaceWrite, "KOVA_SANDBOX_MODE overrides");
        assert_eq!(resolve_sandbox_mode(&enabled_ro, Some("off"), Some("bogus")), SandboxMode::DangerFullAccess, "invalid env mode ignored");
        let enabled_full = IntentPolicyConfig { sandbox_enabled: true, sandbox_mode: SandboxMode::DangerFullAccess, ..IntentPolicyConfig::default() };
        assert_eq!(resolve_sandbox_mode(&enabled_full, None, None), SandboxMode::DangerFullAccess);
    }

    #[test]
    fn plan_sandbox_command_bwrap_modes_and_network_toggle() {
        let args = vec!["-la".to_string()];
        let cwd = Path::new("/work/repo");

        // workspace-write + no network: writable bind of cwd, tmpfs /tmp, --unshare-net.
        let plan = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, false, "ls", &args, cwd, true, None, false);
        assert_eq!(plan.backend, "bwrap");
        assert!(plan.enforced && plan.requested);
        assert_eq!(plan.program, "bwrap");
        assert!(plan.fallback_reason.is_none());
        let joined = plan.args.join(" ");
        assert!(joined.contains("--unshare-pid --unshare-net --die-with-parent"), "{joined}");
        assert!(joined.contains("--ro-bind / /"), "{joined}");
        assert!(joined.contains("--tmpfs /tmp"), "{joined}");
        assert!(joined.contains("--bind /work/repo /work/repo"), "{joined}");
        assert!(joined.contains("--chdir /work/repo -- ls -la"), "{joined}");

        // workspace-write + network allowed: no --unshare-net.
        let plan = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, true, "ls", &args, cwd, true, None, false);
        assert!(!plan.args.contains(&"--unshare-net".to_string()));
        assert!(plan.args.contains(&"--bind".to_string()));

        // read-only: workspace is NOT bound read-write; /tmp stays a writable tmpfs.
        let plan = plan_sandbox_command("linux", SandboxMode::ReadOnly, true, "ls", &args, cwd, true, None, false);
        assert_eq!(plan.backend, "bwrap");
        assert!(plan.enforced);
        let joined = plan.args.join(" ");
        assert!(joined.contains("--ro-bind / /"), "{joined}");
        assert!(joined.contains("--tmpfs /tmp"), "{joined}");
        assert!(!plan.args.contains(&"--bind".to_string()), "read-only must not bind cwd writable: {joined}");
        assert!(joined.contains("--chdir /work/repo -- ls -la"), "{joined}");

        // danger-full-access: never wrapped, no fallback diagnostic.
        let plan = plan_sandbox_command("linux", SandboxMode::DangerFullAccess, false, "ls", &args, cwd, true, None, false);
        assert!(!plan.requested && !plan.enforced);
        assert_eq!(plan.backend, "none");
        assert_eq!(plan.program, "ls");
        assert_eq!(plan.args, args);
        assert!(plan.fallback_reason.is_none());
    }

    #[test]
    fn plan_sandbox_command_seatbelt_profiles_by_mode() {
        let args = vec!["test".to_string()];
        let cwd = Path::new("/work/repo");

        // workspace-write + no network.
        let plan = plan_sandbox_command("macos", SandboxMode::WorkspaceWrite, false, "cargo", &args, cwd, false, None, true);
        assert_eq!(plan.backend, "seatbelt");
        assert!(plan.enforced);
        assert_eq!(plan.program, "sandbox-exec");
        let profile = plan.profile.expect("seatbelt profile");
        assert!(profile.contains("(deny file-write*)"));
        assert!(profile.contains("(allow file-write* (subpath \"/work/repo\") (subpath \"/tmp\") (subpath \"/private/tmp\") (literal \"/dev/null\"))"), "{profile}");
        assert!(profile.contains("(deny network*)"));
        assert_eq!(plan.args[0], "-p");
        assert_eq!(plan.args[1], profile);
        assert_eq!(plan.args[2], "cargo");
        assert_eq!(plan.args[3], "test");

        // workspace-write + network allowed: no network deny.
        let plan = plan_sandbox_command("macos", SandboxMode::WorkspaceWrite, true, "cargo", &args, cwd, false, None, true);
        let profile = plan.profile.unwrap();
        assert!(!profile.contains("(deny network*)"));
        assert!(profile.contains("(subpath \"/work/repo\")"));

        // read-only: workspace not writable, /tmp + /dev/null still allowed.
        let plan = plan_sandbox_command("macos", SandboxMode::ReadOnly, false, "cargo", &args, cwd, false, None, true);
        let profile = plan.profile.unwrap();
        assert!(profile.contains("(deny file-write*)"));
        assert!(!profile.contains("/work/repo"), "read-only profile must not allow workspace writes: {profile}");
        assert!(profile.contains("(allow file-write* (subpath \"/tmp\") (subpath \"/private/tmp\") (literal \"/dev/null\"))"), "{profile}");
        assert!(profile.contains("(deny network*)"));

        // sandbox-exec missing: graceful fallback with a clear diagnostic.
        let plan = plan_sandbox_command("macos", SandboxMode::WorkspaceWrite, true, "cargo", &args, cwd, false, None, false);
        assert!(!plan.enforced);
        assert_eq!(plan.backend, "none");
        assert_eq!(plan.program, "cargo");
        let reason = plan.fallback_reason.expect("fallback diagnostic");
        assert!(reason.contains("workspace-write") && reason.contains("not enforced") && reason.contains("sandbox-exec"), "{reason}");
    }

    #[test]
    fn plan_sandbox_command_landlock_backend_and_fallbacks() {
        let args = vec!["sh".to_string(), "-c".to_string(), "echo hi".to_string()];
        let cwd = Path::new("/work/repo");

        // bwrap is preferred when both are available; Landlock is the fallback.
        let plan = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, false, "sh", &args, cwd, false, Some(4), false);
        assert_eq!(plan.backend, "landlock");
        assert!(plan.enforced);
        assert_eq!(plan.program, "sh");
        assert_eq!(plan.args, args, "Landlock confines the real binary in-process");
        assert!(plan.fallback_reason.is_none());
        let preferred = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, false, "sh", &args, cwd, true, Some(4), false);
        assert_eq!(preferred.backend, "bwrap");

        // ABI < 4 cannot restrict TCP: fine when network is allowed, fallback when it isn't.
        let ok = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, true, "sh", &args, cwd, false, Some(3), false);
        assert_eq!(ok.backend, "landlock");
        assert!(ok.enforced);
        let net_denied = plan_sandbox_command("linux", SandboxMode::WorkspaceWrite, false, "sh", &args, cwd, false, Some(3), false);
        assert!(!net_denied.enforced);
        assert_eq!(net_denied.backend, "none");
        let reason = net_denied.fallback_reason.expect("fallback diagnostic");
        assert!(reason.contains("Landlock ABI 3") && reason.contains("bwrap"), "{reason}");

        // No backend at all (Linux without bwrap/Landlock, Windows, unknown OS): graceful fallback.
        for (platform, bwrap, abi, seatbelt) in [
            ("linux", false, None, false),
            ("windows", false, None, false),
            ("freebsd", false, None, false),
        ] {
            let plan = plan_sandbox_command(platform, SandboxMode::ReadOnly, true, "sh", &args, cwd, bwrap, abi, seatbelt);
            assert!(!plan.enforced, "{platform}");
            assert!(plan.requested, "{platform}");
            assert_eq!(plan.backend, "none", "{platform}");
            assert_eq!(plan.program, "sh", "{platform}");
            let reason = plan.fallback_reason.expect("fallback diagnostic");
            assert!(reason.contains("read-only") && reason.contains("not enforced"), "{platform}: {reason}");
        }
        let windows = plan_sandbox_command("windows", SandboxMode::WorkspaceWrite, true, "cmd", &args, cwd, false, None, false);
        assert!(windows.fallback_reason.unwrap().contains("Windows has no bwrap/Landlock/Seatbelt backend"));
    }

    #[test]
    fn append_sandbox_diagnostic_adds_only_fallback_reason() {
        let args = vec!["ls".to_string()];
        let cwd = Path::new("/work/repo");
        // Windows has no kernel backend: the diagnostic is appended once.
        let plan = plan_sandbox_command("windows", SandboxMode::WorkspaceWrite, true, "ls", &args, cwd, false, None, false);
        let mut out = "exit=0\nhello".to_string();
        append_sandbox_diagnostic(&mut out, &plan);
        assert!(out.starts_with("exit=0\nhello"), "{out}");
        assert_eq!(out.matches("[sandbox]").count(), 1, "{out}");
        assert!(out.contains("sandbox mode 'workspace-write' requested but not enforced"), "{out}");
        // danger-full-access: nothing appended.
        let plan = plan_sandbox_command("windows", SandboxMode::DangerFullAccess, true, "ls", &args, cwd, false, None, false);
        let mut out = "exit=0\nhello".to_string();
        append_sandbox_diagnostic(&mut out, &plan);
        assert_eq!(out, "exit=0\nhello");
    }

    #[test]
    fn landlock_write_roots_follow_sandbox_mode() {
        let cwd = Path::new("/work/repo");
        let ws = landlock_write_roots_for_mode(cwd, SandboxMode::WorkspaceWrite);
        assert_eq!(ws, vec![PathBuf::from("/work/repo"), PathBuf::from("/tmp"), PathBuf::from("/dev/null")]);
        let ro = landlock_write_roots_for_mode(cwd, SandboxMode::ReadOnly);
        assert_eq!(ro, vec![PathBuf::from("/tmp"), PathBuf::from("/dev/null")]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_sandbox_restricts_writes_and_network() {
        // Kernel-level integration test: runs only when the host kernel exposes Landlock.
        let Some(abi) = landlock_abi_version() else {
            return;
        };
        // Place work & outside directories outside /tmp because confined modes allow /tmp writes.
        let parent = dirs::home_dir()
            .filter(|p| !p.starts_with("/tmp"))
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        if parent.starts_with("/tmp") {
            return;
        }
        let base = parent.join(format!(".kova-ll-test-{}", std::process::id()));
        let work = base.join("work");
        let outside = base.join("outside");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let run = |mode: SandboxMode, allow_network: bool, bin: &str, args: &[&str]| -> (Option<i32>, String) {
            let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            let mut cmd = landlock_wrap_command(bin, &args, &work, mode, allow_network).expect("landlock wrap");
            cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
            let out = cmd.output().expect("spawn landlocked command");
            (out.status.code(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
        };

        // workspace-write: writes inside the workspace succeed.
        let (code, text) = run(SandboxMode::WorkspaceWrite, true, "sh", &["-c", "echo inside-ok > inside.txt && cat inside.txt"]);
        assert_eq!(code, Some(0), "workspace write failed: {text}");
        assert!(text.contains("inside-ok"), "{text}");
        // workspace-write: writes outside the workspace (and /tmp) are denied by the kernel.
        let outside_file = outside.join("blocked.txt");
        let script = format!("echo nope > '{}'", outside_file.display());
        let (code, text) = run(SandboxMode::WorkspaceWrite, true, "sh", &["-c", &script]);
        assert_ne!(code, Some(0), "write outside the sandbox unexpectedly succeeded: {text}");
        assert!(!outside_file.exists(), "outside file must not be created");
        // /tmp stays writable in both confined modes.
        let tmp_file = format!("/tmp/kova-landlock-{}.txt", std::process::id());
        let (code, text) = run(SandboxMode::WorkspaceWrite, true, "sh", &["-c", &format!("echo tmp-ok > {tmp_file} && cat {tmp_file}")]);
        assert_eq!(code, Some(0), "/tmp write failed: {text}");
        let _ = std::fs::remove_file(&tmp_file);
        // read-only: writes inside the workspace are denied; /tmp is still allowed.
        let (code, text) = run(SandboxMode::ReadOnly, true, "sh", &["-c", "echo nope > ro.txt"]);
        assert_ne!(code, Some(0), "read-only workspace write unexpectedly succeeded: {text}");
        assert!(!work.join("ro.txt").exists());
        let (code, text) = run(SandboxMode::ReadOnly, true, "sh", &["-c", &format!("echo ro-tmp > {tmp_file} && cat {tmp_file}")]);
        assert_eq!(code, Some(0), "read-only /tmp write failed: {text}");
        let _ = std::fs::remove_file(&tmp_file);

        // Network toggle (Landlock ABI >= 4, TCP connect): allowed vs denied.
        if abi >= 4 && cli_available("node") {
            let node_connect = |port: u16| {
                format!("const s=require('net').connect({port},'127.0.0.1',()=>process.exit(0)); s.on('error',e=>{{console.error('ERR '+e.code);process.exit(3);}}); setTimeout(()=>process.exit(4),3000);")
            };
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || { let _ = listener.accept(); });
            let s = node_connect(port);
            let (code, text) = run(SandboxMode::WorkspaceWrite, true, "node", &["-e", &s]);
            assert_eq!(code, Some(0), "network-allowed connect failed: {text}");

            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || { let _ = listener.accept(); });
            let s = node_connect(port);
            let (code, text) = run(SandboxMode::WorkspaceWrite, false, "node", &["-e", &s]);
            assert_ne!(code, Some(0), "network-denied connect unexpectedly succeeded: {text}");
            assert!(text.contains("EPERM") || text.contains("EACCES"), "expected EPERM/EACCES, got: {text}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn permission_rules_aliases_specifiers_and_precedence() {
        let rules = PermissionRules {
            allow: vec![
                "Bash(git status:*)".into(),
                "Edit(src/**/*.rs)".into(),
                "WebFetch(domain:example.com)".into(),
                "mcp__oqvian__*".into(),
            ],
            ask: vec!["Bash(git push:*)".into()],
            deny: vec!["Read(.env*)".into(), "Bash(git push --force:*)".into()],
        };

        assert_eq!(
            evaluate_permission_rules(&rules, "run_command", &json!({"bin": "git", "args": ["status", "-s"]})),
            Some(RuleVerdict::AutoAllow)
        );
        assert!(matches!(
            evaluate_permission_rules(&rules, "run_command", &json!({"bin": "git", "args": ["push", "origin", "main"]})),
            Some(RuleVerdict::Ask(_))
        ));
        // Deny beats ask.
        assert!(matches!(
            evaluate_permission_rules(&rules, "run_command", &json!({"bin": "git", "args": ["push", "--force"]})),
            Some(RuleVerdict::Deny(_))
        ));
        // Path glob with `..` normalization.
        assert_eq!(
            evaluate_permission_rules(&rules, "edit_file", &json!({"path": "foo/../src/app/main.rs"})),
            Some(RuleVerdict::AutoAllow)
        );
        assert!(matches!(
            evaluate_permission_rules(&rules, "read_file", &json!({"path": "dir/../.env.local"})),
            Some(RuleVerdict::Deny(_))
        ));
        // WebFetch domain exact and subdomain match.
        assert_eq!(
            evaluate_permission_rules(&rules, "web_fetch", &json!({"url": "https://example.com/a"})),
            Some(RuleVerdict::AutoAllow)
        );
        assert_eq!(
            evaluate_permission_rules(&rules, "web_fetch", &json!({"url": "https://sub.example.com/a"})),
            Some(RuleVerdict::AutoAllow)
        );
        assert_eq!(
            evaluate_permission_rules(&rules, "web_fetch", &json!({"url": "https://notexample.com/a"})),
            None
        );
        // MCP wildcard glob.
        assert_eq!(
            evaluate_permission_rules(&rules, "mcp__oqvian__kb", &json!({})),
            Some(RuleVerdict::AutoAllow)
        );
    }

    #[test]
    fn intent_contract_normalizes_dotdot_and_uppercase_patterns() {
        let c = IntentContract {
            denied_command_patterns: vec!["GIT PUSH --FORCE".into()],
            ..IntentContract::default()
        };
        assert!(matches!(
            evaluate_intent_contract(&c, "write_file", &json!({"path": "src/../.env"}), 0),
            PolicyVerdict::Deny(_)
        ));
        assert!(matches!(
            evaluate_intent_contract(&c, "run_command", &json!({"bin": "git", "args": ["push", "--force"]}), 0),
            PolicyVerdict::Deny(_)
        ));
    }
}
