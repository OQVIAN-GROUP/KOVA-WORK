//! Native Agent Client Protocol (ACP) JSON-RPC 2.0 server over stdio.
//!
//! Enables editors (Zed, Neovim, JetBrains, VS Code) to drive KOVA's Rust engine
//! directly using JSON-RPC 2.0 over stdin/stdout with NDJSON or Content-Length framing,
//! without any extra dependencies.
//!
//! Supports concurrent request dispatch with serialized stdout framing,
//! per-session `session/cancel` (during active execution or tool approval),
//! mid-turn `session/steer` / `steer: true` prompting, `session/approve`,
//! usage accounting on cancellation, and EOF cleanup.

use crate::agent_engine::{
    approve_engine_run_inner, cancel_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, steer_engine_run_inner, AgentEngineState, ApprovalDecision,
    EngineRunStatus, PermissionMode,
};
use crate::agent_store::{create_session, get_session, list_events, AgentStoreState};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::Scope;
use std::time::Duration;

const JSONRPC_PARSE_ERROR: i64 = -32700;
const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const JSONRPC_INVALID_PARAMS: i64 = -32602;
const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// Custom ACP error codes.
const SESSION_NOT_FOUND: i64 = -32001;
const SESSION_BUSY: i64 = -32002;
const MAX_ACP_FRAME_SIZE: usize = 16 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Clone, Debug)]
struct AcpSession {
    workspace_id: String,
    cwd: PathBuf,
    provider: Option<String>,
    model: Option<String>,
    permission_mode: Option<PermissionMode>,
    effort: Option<String>,
    active_run_id: Option<String>,
}

#[derive(Default)]
struct AcpState {
    sessions: HashMap<String, AcpSession>,
    session_seq: u64,
}

type PromptStarter<'a> = dyn Fn(
        &AgentEngineState,
        &AgentStoreState,
        &AcpSession,
        &str,
        String,
    ) -> Result<String, String>
    + Sync
    + 'a;

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

fn write_json_line_locked<W: Write + Send>(
    writer: &Mutex<W>,
    val: &Value,
) -> Result<(), String> {
    let line = serde_json::to_string(val).map_err(|e| format!("serialize failed: {e}"))?;
    let mut guard = writer
        .lock()
        .map_err(|_| "stdout writer lock poisoned".to_string())?;
    guard
        .write_all(line.as_bytes())
        .and_then(|_| guard.write_all(b"\n"))
        .and_then(|_| guard.flush())
        .map_err(|e| format!("write failed: {e}"))
}

/// Extracts plain prompt text from a `prompt` parameter value.
pub(crate) fn extract_prompt_text(prompt: Option<&Value>) -> String {
    let Some(p) = prompt else {
        return String::new();
    };
    if let Some(s) = p.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = p.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(Value::as_str) {
                if !t.trim().is_empty() {
                    parts.push(t.trim().to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

/// Builds the effective prompt payload by appending embedded resource/context
/// blocks (`resources`, `embeddedContext`, or `contextBlocks`) as fenced
/// sections so the model sees them as part of the prompt.
pub(crate) fn build_prompt_payload(prompt: &str, params: Option<&Value>) -> String {
    let mut blocks: Vec<String> = Vec::new();
    if let Some(p) = params {
        for key in ["resources", "embeddedContext", "contextBlocks"] {
            if let Some(items) = p.get(key).and_then(Value::as_array) {
                for item in items {
                    let uri = item
                        .get("uri")
                        .or_else(|| item.get("path"))
                        .and_then(Value::as_str)
                        .unwrap_or("(unnamed resource)");
                    let text = item
                        .get("text")
                        .or_else(|| item.get("content"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    blocks.push(format!(
                        "\n--- context resource: {uri} ---\n{text}\n--- end context resource: {uri} ---"
                    ));
                }
            }
        }
    }
    let mut out = prompt.trim().to_string();
    for b in blocks {
        out.push_str(&b);
    }
    out
}

fn parse_perm_mode_opt(raw: Option<&str>) -> Option<PermissionMode> {
    match raw?.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "plan" => Some(PermissionMode::Plan),
        "manual" => Some(PermissionMode::Manual),
        "ask" => Some(PermissionMode::Ask),
        "accept_edits" | "acceptedits" => Some(PermissionMode::AcceptEdits),
        "bypass" => Some(PermissionMode::Bypass),
        _ => None,
    }
}

fn parse_approval_decision(raw: Option<&str>) -> Option<ApprovalDecision> {
    match raw?.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "allow_once" | "allowonce" | "allow" | "approve" => Some(ApprovalDecision::Approve),
        "allow_session" | "allowsession" | "accept_edits" | "acceptedits" => {
            Some(ApprovalDecision::AcceptEdits)
        }
        "deny" | "reject" => Some(ApprovalDecision::Deny),
        _ => None,
    }
}

fn tool_call_status_str(running: bool, ok: bool) -> &'static str {
    if running {
        "in_progress"
    } else if ok {
        "completed"
    } else {
        "failed"
    }
}

fn default_start_prompt(
    eng: &AgentEngineState,
    st: &AgentStoreState,
    sess: &AcpSession,
    sid: &str,
    prompt_text: String,
) -> Result<String, String> {
    let provider = sess
        .provider
        .clone()
        .unwrap_or_else(|| "openai-api".to_string());
    let model = sess.model.clone().unwrap_or_default();
    let repo_cwd = sess.cwd.to_string_lossy().to_string();
    let started = start_engine_run_inner(
        eng,
        st,
        None,
        sess.workspace_id.clone(),
        provider,
        model,
        repo_cwd,
        prompt_text,
        Some(sid.to_string()),
        None,
        None,
        Some(sess.permission_mode.unwrap_or(PermissionMode::Plan)),
        None,
        None,
        None,
        None,
        sess.effort.clone(),
        None,
        None,
        None,
    )?;
    Ok(started.run_id)
}

fn cancel_all_active_runs(state: &Arc<Mutex<AcpState>>, engine: Option<&AgentEngineState>) {
    let Some(eng) = engine else {
        return;
    };
    let active_ids: Vec<String> = match state.lock() {
        Ok(guard) => guard
            .sessions
            .values()
            .filter_map(|s| s.active_run_id.clone())
            .collect(),
        Err(_) => return,
    };
    for run_id in active_ids {
        let _ = cancel_engine_run_inner(eng, &run_id);
    }
}

#[allow(clippy::too_many_arguments)]
fn dispatch_request<'scope, 'env, W: Write + Send>(
    scope: &'scope Scope<'scope, 'env>,
    msg: Value,
    state: &'env Arc<Mutex<AcpState>>,
    store: Option<&'env AgentStoreState>,
    engine: Option<&'env AgentEngineState>,
    writer: &'env Mutex<W>,
    starter: &'env PromptStarter<'env>,
) -> Result<(), String> {
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        write_json_line_locked(
            writer,
            &jsonrpc_err(id, JSONRPC_INVALID_REQUEST, "Missing method"),
        )?;
        return Ok(());
    };
    let params = msg.get("params");

    match method {
        "initialize" => {
            write_json_line_locked(
                writer,
                &jsonrpc_ok(
                    id,
                    json!({
                        "protocolVersion": 1,
                        "agentInfo": {
                            "name": "kova",
                            "version": env!("CARGO_PKG_VERSION"),
                        },
                        "agentCapabilities": {
                            "loadSession": true,
                            "defaultPermissionMode": "plan",
                            "steering": true,
                            "toolApproval": true,
                            "promptCapabilities": {
                                "embeddedContext": true,
                            }
                        }
                    }),
                ),
            )?;
        }
        "session/new" => {
            let cwd_str = params
                .and_then(|p| p.get("cwd"))
                .and_then(Value::as_str)
                .unwrap_or(".");
            let cwd = PathBuf::from(cwd_str);
            let provider = params
                .and_then(|p| p.get("provider"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let model = params
                .and_then(|p| p.get("model"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let raw_perm = params
                .and_then(|p| p.get("permissionMode"))
                .and_then(Value::as_str);
            let permission_mode = match parse_perm_mode_opt(raw_perm) {
                Some(PermissionMode::Bypass) => {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_err(
                            id,
                            JSONRPC_INVALID_PARAMS,
                            "permissionMode 'bypass' is not allowed over ACP",
                        ),
                    )?;
                    return Ok(());
                }
                Some(mode) => Some(mode),
                None => Some(PermissionMode::Plan),
            };
            let effort = params
                .and_then(|p| p.get("effort"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let mut st_guard = state
                .lock()
                .map_err(|_| "ACP state lock poisoned".to_string())?;
            st_guard.session_seq += 1;
            let seq = st_guard.session_seq;
            let sid = if let Some(st) = store {
                if let Ok(conn) = st.0.lock() {
                    create_session(
                        &conn,
                        "acp",
                        "ACP Session",
                        &cwd.to_string_lossy(),
                        provider.as_deref().unwrap_or("openai-api"),
                        model.as_deref().unwrap_or(""),
                    )
                    .map(|s| s.id)
                    .unwrap_or_else(|_| format!("acp-{seq}"))
                } else {
                    format!("acp-{seq}")
                }
            } else {
                format!("acp-{seq}")
            };
            st_guard.sessions.insert(
                sid.clone(),
                AcpSession {
                    workspace_id: "acp".to_string(),
                    cwd,
                    provider,
                    model,
                    permission_mode,
                    effort,
                    active_run_id: None,
                },
            );
            drop(st_guard);
            write_json_line_locked(writer, &jsonrpc_ok(id, json!({ "sessionId": sid })))?;
        }
        "session/cancel" => {
            let sid = params
                .and_then(|p| p.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let active_run = state
                .lock()
                .ok()
                .and_then(|g| g.sessions.get(sid).and_then(|s| s.active_run_id.clone()));
            let mut cancelled = false;
            let mut cancelled_run_id: Option<String> = None;
            if let (Some(run_id), Some(eng)) = (active_run, engine) {
                let _ = cancel_engine_run_inner(eng, &run_id);
                cancelled = true;
                cancelled_run_id = Some(run_id);
            }
            if !id.is_null() {
                let result = match cancelled_run_id {
                    Some(rid) => json!({ "cancelled": cancelled, "runId": rid }),
                    None => json!({ "cancelled": cancelled }),
                };
                write_json_line_locked(writer, &jsonrpc_ok(id, result))?;
            }
        }
        "session/steer" => {
            let sid = params
                .and_then(|p| p.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let text = params
                .and_then(|p| p.get("prompt").or_else(|| p.get("message")))
                .map(|v| extract_prompt_text(Some(v)))
                .unwrap_or_default();
            if sid.is_empty() || text.is_empty() {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(
                        id,
                        JSONRPC_INVALID_PARAMS,
                        "sessionId and prompt/message are required",
                    ),
                )?;
                return Ok(());
            }
            let active_run = state
                .lock()
                .ok()
                .and_then(|g| g.sessions.get(sid).and_then(|s| s.active_run_id.clone()));
            let (Some(run_id), Some(eng)) = (active_run, engine) else {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "No active run for sessionId"),
                )?;
                return Ok(());
            };
            match steer_engine_run_inner(eng, &run_id, &text) {
                Ok(_) => {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_ok(id, json!({ "steered": true, "runId": run_id })),
                    )?;
                }
                Err(e) => {
                    write_json_line_locked(writer, &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e))?;
                }
            }
        }
        "session/approve" => {
            let sid = params
                .and_then(|p| p.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let call_id = params
                .and_then(|p| p.get("callId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let decision = parse_approval_decision(
                params
                    .and_then(|p| p.get("decision"))
                    .and_then(Value::as_str),
            );
            let Some(decision) = decision else {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(
                        id,
                        JSONRPC_INVALID_PARAMS,
                        "Invalid decision (expected allow_once, allow_session, or deny)",
                    ),
                )?;
                return Ok(());
            };
            if sid.is_empty() || call_id.is_empty() {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(
                        id,
                        JSONRPC_INVALID_PARAMS,
                        "sessionId and callId are required",
                    ),
                )?;
                return Ok(());
            }
            let active_run = state
                .lock()
                .ok()
                .and_then(|g| g.sessions.get(sid).and_then(|s| s.active_run_id.clone()));
            let (Some(run_id), Some(eng)) = (active_run, engine) else {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "No active run for sessionId"),
                )?;
                return Ok(());
            };
            match approve_engine_run_inner(eng, &run_id, call_id, decision) {
                Ok(val) => {
                    write_json_line_locked(writer, &jsonrpc_ok(id, val))?;
                }
                Err(e) => {
                    write_json_line_locked(writer, &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e))?;
                }
            }
        }
        "session/load" => {
            let session_id = params
                .and_then(|p| p.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if session_id.is_empty() {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "sessionId is required"),
                )?;
                return Ok(());
            }
            let Some(st) = store else {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "No store available"),
                )?;
                return Ok(());
            };
            let loaded = {
                let Ok(guard) = st.0.lock() else {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "Store lock poisoned"),
                    )?;
                    return Ok(());
                };
                let conn = &*guard;
                get_session(conn, &session_id).map(|session| {
                    let events = list_events(conn, &session_id).unwrap_or_default();
                    let updates: Vec<Value> = events
                        .iter()
                        .map(|ev| {
                            serde_json::json!({
                                "seq": ev.seq,
                                "type": ev.event_type,
                                "payload": serde_json::from_str::<Value>(&ev.payload_json).unwrap_or(Value::Null),
                                "createdAtMs": ev.created_at_ms,
                            })
                        })
                        .collect();
                    (session, updates)
                })
            };
            match loaded {
                Ok((session, updates)) => {
                    if let Ok(mut g) = state.lock() {
                        g.sessions.insert(
                            session.id.clone(),
                            AcpSession {
                                workspace_id: session.workspace_id.clone(),
                                cwd: PathBuf::from(&session.repo_cwd),
                                provider: Some(session.provider_id.clone()),
                                model: Some(session.model.clone()),
                                permission_mode: Some(PermissionMode::Plan),
                                effort: None,
                                active_run_id: None,
                            },
                        );
                    }
                    write_json_line_locked(
                        writer,
                        &jsonrpc_ok(
                            id,
                            json!({
                                "sessionId": session.id,
                                "workspaceId": session.workspace_id,
                                "title": session.title,
                                "repoCwd": session.repo_cwd,
                                "providerId": session.provider_id,
                                "model": session.model,
                                "headSeq": session.head_seq,
                                "events": updates,
                            }),
                        ),
                    )?;
                }
                Err(_) => {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_err(
                            id,
                            SESSION_NOT_FOUND,
                            &format!("Session not found: {session_id}"),
                        ),
                    )?;
                }
            }
        }
        "session/prompt" => {
            let sid = params
                .and_then(|p| p.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let raw_prompt = extract_prompt_text(params.and_then(|p| p.get("prompt")));
            let prompt_text = build_prompt_payload(&raw_prompt, params);
            let steer_requested = params
                .and_then(|p| p.get("steer"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if sid.is_empty() || raw_prompt.is_empty() {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(
                        id,
                        JSONRPC_INVALID_PARAMS,
                        "sessionId and prompt are required",
                    ),
                )?;
                return Ok(());
            }
            let (sess_snapshot, existing_run_id) = {
                let Ok(g) = state.lock() else {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "ACP state lock poisoned"),
                    )?;
                    return Ok(());
                };
                match g.sessions.get(&sid) {
                    Some(s) => (s.clone(), s.active_run_id.clone()),
                    None => {
                        drop(g);
                        write_json_line_locked(
                            writer,
                            &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "Unknown sessionId"),
                        )?;
                        return Ok(());
                    }
                }
            };
            let (Some(st), Some(eng)) = (store, engine) else {
                write_json_line_locked(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "Engine runtime unavailable"),
                )?;
                return Ok(());
            };
            if let Some(active_run_id) = existing_run_id {
                if steer_requested {
                    match steer_engine_run_inner(eng, &active_run_id, &prompt_text) {
                        Ok(_) => {
                            write_json_line_locked(
                                writer,
                                &jsonrpc_ok(
                                    id,
                                    json!({ "steered": true, "runId": active_run_id }),
                                ),
                            )?;
                        }
                        Err(e) => {
                            write_json_line_locked(
                                writer,
                                &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e),
                            )?;
                        }
                    }
                } else {
                    write_json_line_locked(
                        writer,
                        &jsonrpc_err(
                            id,
                            SESSION_BUSY,
                            "Session already has an active prompt; send session/cancel or set steer: true",
                        ),
                    )?;
                }
                return Ok(());
            }
            let run_id = match starter(eng, st, &sess_snapshot, &sid, prompt_text) {
                Ok(rid) => rid,
                Err(e) => {
                    write_json_line_locked(writer, &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e))?;
                    return Ok(());
                }
            };
            if let Ok(mut g) = state.lock() {
                if let Some(s) = g.sessions.get_mut(&sid) {
                    s.active_run_id = Some(run_id.clone());
                }
            }
            let state_ref = Arc::clone(state);
            scope.spawn(move || {
                let rx = crate::agent_engine::event_bus::subscribe_run_events(&run_id);
                let mut sent_len = 0usize;
                let mut tool_statuses: HashMap<String, &'static str> = HashMap::new();
                let mut last_approval_call_id: Option<String> = None;
                let (stop_reason, final_usage, final_turns) = loop {
                    match poll_engine_run_inner(eng, &run_id) {
                        Ok(snap) => {
                            if snap.text.len() > sent_len {
                                let delta = &snap.text[sent_len..];
                                sent_len = snap.text.len();
                                let _ = write_json_line_locked(
                                    writer,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": sid,
                                            "update": {
                                                "sessionUpdate": "agent_message_chunk",
                                                "content": { "type": "text", "text": delta }
                                            }
                                        }
                                    }),
                                );
                            }
                            for tc in &snap.tool_calls {
                                let st_str = tool_call_status_str(tc.running, tc.ok);
                                let prev = tool_statuses.get(&tc.call_id).copied();
                                if prev != Some(st_str) {
                                    tool_statuses.insert(tc.call_id.clone(), st_str);
                                    let mut update = json!({
                                        "sessionUpdate": "tool_call_update",
                                        "toolCallId": tc.call_id,
                                        "title": tc.summary,
                                        "status": st_str,
                                    });
                                    if let Some(change) = &tc.change {
                                        update["content"] = json!([{
                                            "type": "diff",
                                            "path": change.path,
                                            "diff": change.diff,
                                            "added": change.added,
                                            "removed": change.removed,
                                        }]);
                                    }
                                    let _ = write_json_line_locked(
                                        writer,
                                        &json!({
                                            "jsonrpc": "2.0",
                                            "method": "session/update",
                                            "params": {
                                                "sessionId": sid,
                                                "update": update
                                            }
                                        }),
                                    );
                                }
                            }
                            if let Some(ref pa) = snap.pending_approval {
                                if last_approval_call_id.as_deref() != Some(pa.call_id.as_str()) {
                                    last_approval_call_id = Some(pa.call_id.clone());
                                    let _ = write_json_line_locked(
                                        writer,
                                        &json!({
                                            "jsonrpc": "2.0",
                                            "method": "session/update",
                                            "params": {
                                                "sessionId": sid,
                                                "update": {
                                                    "sessionUpdate": "permission_request",
                                                    "callId": pa.call_id,
                                                    "toolName": pa.tool_name,
                                                    "summary": pa.summary,
                                                    "args": pa.args_preview,
                                                }
                                            }
                                        }),
                                    );
                                }
                            }
                            if snap.done {
                                let reason = match snap.status {
                                    EngineRunStatus::Cancelled => "cancelled",
                                    EngineRunStatus::Limited => "max_tokens",
                                    _ => "end_turn",
                                };
                                break (reason, Some(snap.usage), snap.turns);
                            }
                        }
                        Err(_) => break ("end_turn", None, 0),
                    }
                    let _ = rx.recv_timeout(POLL_INTERVAL);
                    while rx.try_recv().is_ok() {}
                };
                if let Ok(mut g) = state_ref.lock() {
                    if let Some(s) = g.sessions.get_mut(&sid) {
                        if s.active_run_id.as_deref() == Some(run_id.as_str()) {
                            s.active_run_id = None;
                        }
                    }
                }
                let usage_json = match final_usage {
                    Some(u) => json!({
                        "inputTokens": u.input_tokens,
                        "outputTokens": u.output_tokens,
                        "cacheReadTokens": u.cache_read_tokens,
                        "cacheCreationTokens": u.cache_creation_tokens,
                        "turns": final_turns,
                    }),
                    None => json!({
                        "inputTokens": 0,
                        "outputTokens": 0,
                        "cacheReadTokens": 0,
                        "cacheCreationTokens": 0,
                        "turns": final_turns,
                    }),
                };
                let _ = write_json_line_locked(
                    writer,
                    &jsonrpc_ok(
                        id,
                        json!({
                            "stopReason": stop_reason,
                            "runId": run_id,
                            "usage": usage_json,
                        }),
                    ),
                );
            });
        }
        _ => {
            write_json_line_locked(
                writer,
                &jsonrpc_err(
                    id,
                    JSONRPC_METHOD_NOT_FOUND,
                    &format!("Method not found: {method}"),
                ),
            )?;
        }
    }
    Ok(())
}

enum FrameResult {
    Request(Value),
    Invalid,
    Incomplete,
}

/// Extracts the next complete JSON-RPC frame from the byte buffer.
/// Supports both NDJSON (newline-delimited) and Content-Length framing.
fn next_jsonrpc_frame(buf: &mut Vec<u8>) -> FrameResult {
    // Skip leading newlines/spaces
    let start = buf
        .iter()
        .position(|b| !matches!(*b, b'\n' | b'\r' | b' '))
        .unwrap_or(buf.len());
    if start > 0 {
        buf.drain(..start);
    }
    if buf.is_empty() {
        return FrameResult::Incomplete;
    }

    // Content-Length framing: `Content-Length: N\r\n\r\n{body}`
    if buf.starts_with(b"Content-Length:") {
        let header_end = match buf.windows(4).position(|w| w == b"\r\n\r\n") {
            Some(pos) => pos + 4,
            None if buf.len() > 8192 => {
                buf.clear();
                return FrameResult::Invalid;
            }
            None => return FrameResult::Incomplete, // incomplete headers
        };
        let header_block = match std::str::from_utf8(&buf[..header_end - 4]) {
            Ok(s) => s,
            Err(_) => {
                buf.drain(..header_end);
                return FrameResult::Invalid;
            }
        };
        let mut content_length: Option<usize> = None;
        for line in header_block.split("\r\n") {
            let mut parts = line.splitn(2, ':');
            let name = parts.next().unwrap_or("").trim().to_ascii_lowercase();
            let value = parts.next().unwrap_or("").trim();
            if name == "content-length" {
                content_length = value.parse::<usize>().ok();
            }
        }
        let content_length = match content_length {
            Some(n) => n,
            None => {
                buf.drain(..header_end);
                return FrameResult::Invalid;
            }
        };
        if content_length > MAX_ACP_FRAME_SIZE {
            buf.drain(..header_end);
            return FrameResult::Invalid;
        }
        let body_start = header_end;
        let frame_end = match body_start.checked_add(content_length) {
            Some(end) => end,
            None => {
                buf.drain(..header_end);
                return FrameResult::Invalid;
            }
        };
        if buf.len() < frame_end {
            return FrameResult::Incomplete; // body incomplete
        }
        let body = match std::str::from_utf8(&buf[body_start..frame_end]) {
            Ok(s) => s,
            Err(_) => {
                buf.drain(..frame_end);
                return FrameResult::Invalid;
            }
        };
        let parsed = serde_json::from_str::<Value>(body);
        buf.drain(..frame_end);
        return match parsed {
            Ok(v) => FrameResult::Request(v),
            Err(_) => FrameResult::Invalid,
        };
    }

    // NDJSON framing: one JSON document per line.
    let line_end = match buf.iter().position(|b| *b == b'\n') {
        Some(pos) => pos,
        None if buf.len() > MAX_ACP_FRAME_SIZE => {
            buf.clear();
            return FrameResult::Invalid;
        }
        None => return FrameResult::Incomplete,
    };
    if line_end > MAX_ACP_FRAME_SIZE {
        buf.drain(..line_end + 1);
        return FrameResult::Invalid;
    }
    let mut end = line_end;
    if end > 0 && buf[end - 1] == b'\r' {
        end -= 1;
    }
    let parsed = match std::str::from_utf8(&buf[..end]) {
        Ok(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                buf.drain(..line_end + 1);
                return next_jsonrpc_frame(buf);
            }
            serde_json::from_str::<Value>(trimmed)
        }
        Err(_) => Err(serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid utf8",
        ))),
    };
    buf.drain(..line_end + 1);
    match parsed {
        Ok(v) => FrameResult::Request(v),
        Err(_) => FrameResult::Invalid,
    }
}

fn run_acp_with_io_and_starter<R: BufRead, W: Write + Send>(
    mut reader: R,
    writer: W,
    store: Option<&AgentStoreState>,
    engine: Option<&AgentEngineState>,
    starter: &PromptStarter<'_>,
) -> Result<(), String> {
    let state = Arc::new(Mutex::new(AcpState::default()));
    let writer_mtx = Mutex::new(writer);
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];

    std::thread::scope(|scope| {
        let result = (|| -> Result<(), String> {
            loop {
                let n = match reader.read(&mut chunk) {
                    Ok(n) => n,
                    Err(e) => return Err(format!("stdin read failed: {e}")),
                };
                if n == 0 {
                    break; // EOF
                }
                buf.extend_from_slice(&chunk[..n]);
                loop {
                    match next_jsonrpc_frame(&mut buf) {
                        FrameResult::Request(msg) => {
                            dispatch_request(
                                scope,
                                msg,
                                &state,
                                store,
                                engine,
                                &writer_mtx,
                                starter,
                            )?;
                        }
                        FrameResult::Invalid => {
                            write_json_line_locked(
                                &writer_mtx,
                                &jsonrpc_err(Value::Null, JSONRPC_PARSE_ERROR, "Parse error"),
                            )?;
                        }
                        FrameResult::Incomplete => break, // need more bytes
                    }
                }
            }
            Ok(())
        })();
        // Cancel all active runs on EOF or read error before scope joins worker threads.
        cancel_all_active_runs(&state, engine);
        result
    })
}

pub(crate) fn run_acp_with_io<R: BufRead, W: Write + Send>(
    reader: R,
    writer: W,
    store: Option<&AgentStoreState>,
    engine: Option<&AgentEngineState>,
) -> Result<(), String> {
    run_acp_with_io_and_starter(reader, writer, store, engine, &default_start_prompt)
}

/// Runs the ACP JSON-RPC 2.0 server over stdin/stdout.
pub fn run_acp_stdio() -> i32 {
    let store = match AgentStoreState::init() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: failed to open session store: {e}");
            return 1;
        }
    };
    let engine = AgentEngineState::default();
    let stdin = io::stdin();
    let stdout = io::stdout();
    match run_acp_with_io(stdin.lock(), stdout, Some(&store), Some(&engine)) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("error: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_engine::PendingApproval;
    use std::sync::mpsc::{self, Receiver, Sender};

    struct ChannelReader {
        rx: Receiver<Vec<u8>>,
        pending: Vec<u8>,
        pos: usize,
    }

    impl ChannelReader {
        fn new() -> (Sender<Vec<u8>>, Self) {
            let (tx, rx) = mpsc::channel();
            (
                tx,
                Self {
                    rx,
                    pending: Vec::new(),
                    pos: 0,
                },
            )
        }
    }

    impl io::Read for ChannelReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            while self.pos >= self.pending.len() {
                match self.rx.recv() {
                    Ok(chunk) => {
                        self.pending = chunk;
                        self.pos = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let avail = &self.pending[self.pos..];
            let n = avail.len().min(buf.len());
            buf[..n].copy_from_slice(&avail[..n]);
            self.pos += n;
            Ok(n)
        }
    }

    impl BufRead for ChannelReader {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            while self.pos >= self.pending.len() {
                match self.rx.recv() {
                    Ok(chunk) => {
                        self.pending = chunk;
                        self.pos = 0;
                    }
                    Err(_) => return Ok(&[]),
                }
            }
            Ok(&self.pending[self.pos..])
        }

        fn consume(&mut self, amt: usize) {
            self.pos = (self.pos + amt).min(self.pending.len());
        }
    }

    #[derive(Clone, Default)]
    struct SharedOutput(Arc<Mutex<Vec<u8>>>);

    impl SharedOutput {
        fn messages(&self) -> Vec<Value> {
            let bytes = self.0.lock().unwrap().clone();
            String::from_utf8(bytes)
                .unwrap()
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| serde_json::from_str(l).expect("valid json line"))
                .collect()
        }

        fn wait_for<F: Fn(&Value) -> bool>(&self, pred: F, timeout: Duration) -> Value {
            let start = std::time::Instant::now();
            loop {
                for msg in self.messages() {
                    if pred(&msg) {
                        return msg;
                    }
                }
                assert!(
                    start.elapsed() < timeout,
                    "timed out waiting for ACP message; got: {:?}",
                    self.messages()
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    struct SharedWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for SharedWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn send_json(tx: &Sender<Vec<u8>>, val: Value) {
        let mut s = serde_json::to_string(&val).unwrap();
        s.push('\n');
        tx.send(s.into_bytes()).unwrap();
    }

    #[test]
    fn oversized_unterminated_frames_are_rejected() {
        let mut header = b"Content-Length: ".to_vec();
        header.resize(8193, b'1');
        assert!(matches!(next_jsonrpc_frame(&mut header), FrameResult::Invalid));
        let mut line = vec![b'x'; MAX_ACP_FRAME_SIZE + 1];
        assert!(matches!(next_jsonrpc_frame(&mut line), FrameResult::Invalid));
    }

    #[test]
    fn acp_initialize_session_new_and_unknown_method() {
        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/new\",\"params\":{\"cwd\":\".\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"does/not/exist\"}\n",
            "{bad json\n"
        );
        let mut out = Vec::new();
        run_acp_with_io(input.as_bytes(), &mut out, None, None).unwrap();
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["result"]["protocolVersion"], 1);
        assert_eq!(lines[0]["result"]["agentInfo"]["name"], "kova");
        assert_eq!(
            lines[0]["result"]["agentCapabilities"]["defaultPermissionMode"],
            "plan"
        );
        assert_eq!(lines[0]["result"]["agentCapabilities"]["steering"], true);
        assert!(lines[1]["result"]["sessionId"]
            .as_str()
            .unwrap()
            .starts_with("acp-"));
        assert_eq!(lines[2]["error"]["code"], JSONRPC_METHOD_NOT_FOUND);
        assert_eq!(lines[3]["error"]["code"], JSONRPC_PARSE_ERROR);
    }

    #[test]
    fn acp_rejects_bypass_permission_mode_and_defaults_to_plan() {
        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/new\",\"params\":{\"cwd\":\".\",\"permissionMode\":\"bypass\"}}\n"
        );
        let mut out = Vec::new();
        run_acp_with_io(input.as_bytes(), &mut out, None, None).unwrap();
        let lines: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            lines[0]["result"]["agentCapabilities"]["defaultPermissionMode"],
            "plan"
        );
        assert_eq!(lines[1]["error"]["code"], JSONRPC_INVALID_PARAMS);
    }

    #[test]
    fn acp_extracts_prompt_text_from_blocks() {
        assert_eq!(extract_prompt_text(Some(&json!("hello"))), "hello");
        assert_eq!(
            extract_prompt_text(Some(&json!([
                { "type": "text", "text": "Review this" },
                { "type": "text", "text": "Focus on security" }
            ]))),
            "Review this\nFocus on security"
        );
    }

    #[test]
    fn acp_build_prompt_payload_includes_embedded_context_blocks() {
        let payload = build_prompt_payload(
            "Summarize the workspace",
            Some(&json!({
                "resources": [
                    { "uri": "file:///repo/README.md", "text": "# KOVA AGENT\nagent runtime" }
                ]
            })),
        );
        assert!(payload.contains("Summarize the workspace"));
        assert!(payload.contains("file:///repo/README.md"), "uri embedded");
        assert!(payload.contains("# KOVA AGENT"), "resource text embedded");
        assert!(payload.contains("agent runtime"), "resource body embedded");
    }

    #[test]
    fn acp_content_length_frame_parses_alongside_ndjson() {
        let mut buf = Vec::new();
        let ndjson = "{\"jsonrpc\":\"2.0\",\"method\":\"initialize\",\"id\":1}\n";
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"session/new\",\"id\":2,\"params\":{}}";
        buf.extend_from_slice(ndjson.as_bytes());
        let framed = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        buf.extend_from_slice(framed.as_bytes());
        let a = match next_jsonrpc_frame(&mut buf) {
            FrameResult::Request(v) => v,
            _ => panic!("ndjson frame expected"),
        };
        assert_eq!(a["method"], "initialize");
        let b = match next_jsonrpc_frame(&mut buf) {
            FrameResult::Request(v) => v,
            _ => panic!("content-length frame expected"),
        };
        assert_eq!(b["method"], "session/new");
        assert_eq!(b["id"], 2);
        assert!(matches!(
            next_jsonrpc_frame(&mut buf),
            FrameResult::Incomplete
        ));
    }

    #[test]
    fn acp_rejects_oversized_content_length_frame() {
        let mut buf = format!("Content-Length: {}\r\n\r\n", MAX_ACP_FRAME_SIZE + 1).into_bytes();
        assert!(matches!(next_jsonrpc_frame(&mut buf), FrameResult::Invalid));
    }

    #[test]
    fn acp_session_load_and_prompt() {
        use crate::agent_store::append_event;
        let store = AgentStoreState::open_in_memory().expect("in-memory store");
        let sid = {
            let conn = store.0.lock().unwrap();
            let session = create_session(&conn, "ws", "load test", ".", "openai-api", "gpt-4")
                .expect("create session");
            let _ev = append_event(&conn, &session.id, "user_prompt", "{\"prompt\":\"hello\"}")
                .expect("append event");
            session.id
        };

        let load = serde_json::to_string(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "session/load",
            "params": { "sessionId": sid }
        }))
        .unwrap();
        let prompt = serde_json::to_string(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/prompt",
            "params": { "sessionId": sid, "prompt": "hello" }
        }))
        .unwrap();
        let input = format!("{load}\n{prompt}\n");
        let mut out = Vec::new();
        run_acp_with_io(input.as_bytes(), &mut out, Some(&store), None).unwrap();
        let text = String::from_utf8(out).unwrap();
        let responses: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).expect("valid JSON response"))
            .collect();
        assert_eq!(responses.len(), 2);
        let load_response = &responses[0];
        assert!(
            load_response["error"].is_null(),
            "load should not error: {load_response}"
        );
        assert_eq!(load_response["result"]["sessionId"], sid);
        let events = load_response["result"]["events"]
            .as_array()
            .expect("events array");
        assert!(!events.is_empty(), "expected at least one event");
        assert_eq!(
            responses[1]["error"]["code"], JSONRPC_INTERNAL_ERROR,
            "loaded session should be registered before prompt handling"
        );

        // Unknown session → SESSION_NOT_FOUND
        let input2 = serde_json::to_string(&serde_json::json!({
            "jsonrpc": "2.0", "id": 2, "method": "session/load",
            "params": { "sessionId": "does-not-exist" }
        }))
        .unwrap()
            + "\n";
        let mut out2 = Vec::new();
        run_acp_with_io(input2.as_bytes(), &mut out2, Some(&store), None).unwrap();
        let text2 = String::from_utf8(out2).unwrap();
        let resp2: Value = serde_json::from_str(text2.trim()).expect("valid JSON response");
        assert_eq!(resp2["error"]["code"], SESSION_NOT_FOUND);
    }

    #[test]
    fn acp_cancels_active_prompt_concurrently_with_usage_accounting() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let engine = AgentEngineState::default();
        let (tx, reader) = ChannelReader::new();
        let out = SharedOutput::default();
        let writer = SharedWriter(Arc::clone(&out.0));
        let engine_for_thread = engine.clone();
        let store_for_thread = store.clone();

        let server = std::thread::spawn(move || {
            let starter = |eng: &AgentEngineState,
                           _st: &AgentStoreState,
                           _sess: &AcpSession,
                           sid: &str,
                           _prompt: String| {
                let crate::agent_engine::MockRunHandles {
                    snap,
                    cancelled,
                    ..
                } = eng.insert_mock_run_for_test("run-cancel-1", sid);
                std::thread::spawn(move || {
                    {
                        let mut s = snap.lock().unwrap();
                        s.text.push_str("partial ");
                        s.turns = 1;
                        s.usage.input_tokens = 120;
                        s.usage.output_tokens = 45;
                    }
                    while !cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let mut s = snap.lock().unwrap();
                    s.status = EngineRunStatus::Cancelled;
                    s.done = true;
                });
                Ok("run-cancel-1".to_string())
            };
            run_acp_with_io_and_starter(
                reader,
                writer,
                Some(&store_for_thread),
                Some(&engine_for_thread),
                &starter,
            )
            .unwrap();
        });

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "." } }));
        let created = out.wait_for(|m| m["id"] == 1, Duration::from_secs(2));
        let sid = created["result"]["sessionId"].as_str().unwrap().to_string();

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt", "params": { "sessionId": sid, "prompt": "long task" } }));
        out.wait_for(
            |m| m["method"] == "session/update" && m["params"]["update"]["sessionUpdate"] == "agent_message_chunk",
            Duration::from_secs(2),
        );

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 3, "method": "session/cancel", "params": { "sessionId": sid } }));
        let cancel_resp = out.wait_for(|m| m["id"] == 3, Duration::from_secs(2));
        assert_eq!(cancel_resp["result"]["cancelled"], true);

        let prompt_resp = out.wait_for(|m| m["id"] == 2, Duration::from_secs(2));
        assert_eq!(prompt_resp["result"]["stopReason"], "cancelled");
        assert_eq!(prompt_resp["result"]["usage"]["inputTokens"], 120);
        assert_eq!(prompt_resp["result"]["usage"]["outputTokens"], 45);
        assert_eq!(prompt_resp["result"]["usage"]["turns"], 1);

        drop(tx);
        server.join().unwrap();
    }

    #[test]
    fn acp_cancels_prompt_blocked_on_tool_approval() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let engine = AgentEngineState::default();
        let (tx, reader) = ChannelReader::new();
        let out = SharedOutput::default();
        let writer = SharedWriter(Arc::clone(&out.0));
        let engine_for_thread = engine.clone();
        let store_for_thread = store.clone();

        let server = std::thread::spawn(move || {
            let starter = |eng: &AgentEngineState,
                           _st: &AgentStoreState,
                           _sess: &AcpSession,
                           sid: &str,
                           _prompt: String| {
                let crate::agent_engine::MockRunHandles {
                    snap,
                    cancelled,
                    gate,
                    ..
                } = eng.insert_mock_run_for_test("run-approval-1", sid);
                std::thread::spawn(move || {
                    {
                        let mut s = snap.lock().unwrap();
                        s.pending_approval = Some(PendingApproval {
                            call_id: "call-1".into(),
                            tool_name: "run_command".into(),
                            summary: "rm -rf /tmp/demo".into(),
                            args_preview: "{}".into(),
                            allow_accept_edits: false,
                        });
                    }
                    let guard = gate.decision.lock().unwrap();
                    let _ = gate.cv.wait_timeout_while(
                        guard,
                        Duration::from_secs(5),
                        |slot| slot.is_none() && !cancelled.load(std::sync::atomic::Ordering::Relaxed),
                    );
                    let mut s = snap.lock().unwrap();
                    s.pending_approval = None;
                    s.status = if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                        EngineRunStatus::Cancelled
                    } else {
                        EngineRunStatus::Completed
                    };
                    s.done = true;
                });
                Ok("run-approval-1".to_string())
            };
            run_acp_with_io_and_starter(
                reader,
                writer,
                Some(&store_for_thread),
                Some(&engine_for_thread),
                &starter,
            )
            .unwrap();
        });

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "." } }));
        let sid = out
            .wait_for(|m| m["id"] == 1, Duration::from_secs(2))["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt", "params": { "sessionId": sid, "prompt": "run it" } }));
        let perm_ev = out.wait_for(
            |m| m["method"] == "session/update" && m["params"]["update"]["sessionUpdate"] == "permission_request",
            Duration::from_secs(2),
        );
        assert_eq!(perm_ev["params"]["update"]["callId"], "call-1");

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 3, "method": "session/cancel", "params": { "sessionId": sid } }));
        let prompt_resp = out.wait_for(|m| m["id"] == 2, Duration::from_secs(2));
        assert_eq!(prompt_resp["result"]["stopReason"], "cancelled");

        drop(tx);
        server.join().unwrap();
    }

    #[test]
    fn acp_eof_cancels_all_active_runs_and_exits_cleanly() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let engine = AgentEngineState::default();
        let (tx, reader) = ChannelReader::new();
        let out = SharedOutput::default();
        let writer = SharedWriter(Arc::clone(&out.0));
        let engine_for_thread = engine.clone();
        let store_for_thread = store.clone();
        let seen_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen_cancel_starter = Arc::clone(&seen_cancel);

        let server = std::thread::spawn(move || {
            let starter = |eng: &AgentEngineState,
                           _st: &AgentStoreState,
                           _sess: &AcpSession,
                           sid: &str,
                           _prompt: String| {
                let crate::agent_engine::MockRunHandles {
                    snap,
                    cancelled,
                    ..
                } = eng.insert_mock_run_for_test("run-eof-1", sid);
                let flag = Arc::clone(&seen_cancel_starter);
                std::thread::spawn(move || {
                    while !cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    flag.store(true, std::sync::atomic::Ordering::Relaxed);
                    let mut s = snap.lock().unwrap();
                    s.status = EngineRunStatus::Cancelled;
                    s.done = true;
                });
                Ok("run-eof-1".to_string())
            };
            run_acp_with_io_and_starter(
                reader,
                writer,
                Some(&store_for_thread),
                Some(&engine_for_thread),
                &starter,
            )
            .unwrap();
        });

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "." } }));
        let sid = out
            .wait_for(|m| m["id"] == 1, Duration::from_secs(2))["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt", "params": { "sessionId": sid, "prompt": "work" } }));
        std::thread::sleep(Duration::from_millis(60));
        drop(tx); // EOF
        server.join().unwrap();
        assert!(seen_cancel.load(std::sync::atomic::Ordering::Relaxed));
    }

    #[test]
    fn acp_mid_turn_steering_queues_message_without_blocking() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let engine = AgentEngineState::default();
        let (tx, reader) = ChannelReader::new();
        let out = SharedOutput::default();
        let writer = SharedWriter(Arc::clone(&out.0));
        let engine_for_thread = engine.clone();
        let store_for_thread = store.clone();
        type SteerCapture = Arc<Mutex<Option<Arc<Mutex<Vec<String>>>>>>;
        let captured_steer: SteerCapture = Arc::new(Mutex::new(None));
        let cap_starter = Arc::clone(&captured_steer);

        let server = std::thread::spawn(move || {
            let starter = |eng: &AgentEngineState,
                           _st: &AgentStoreState,
                           _sess: &AcpSession,
                           sid: &str,
                           _prompt: String| {
                let crate::agent_engine::MockRunHandles {
                    snap,
                    cancelled,
                    steer_queue: steer_q,
                    ..
                } = eng.insert_mock_run_for_test("run-steer-1", sid);
                *cap_starter.lock().unwrap() = Some(steer_q);
                std::thread::spawn(move || {
                    while !cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let mut s = snap.lock().unwrap();
                    s.status = EngineRunStatus::Cancelled;
                    s.done = true;
                });
                Ok("run-steer-1".to_string())
            };
            run_acp_with_io_and_starter(
                reader,
                writer,
                Some(&store_for_thread),
                Some(&engine_for_thread),
                &starter,
            )
            .unwrap();
        });

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "." } }));
        let sid = out
            .wait_for(|m| m["id"] == 1, Duration::from_secs(2))["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt", "params": { "sessionId": sid, "prompt": "initial" } }));
        std::thread::sleep(Duration::from_millis(60));

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 3, "method": "session/steer", "params": { "sessionId": sid, "message": "focus on tests" } }));
        let steer_resp = out.wait_for(|m| m["id"] == 3, Duration::from_secs(2));
        assert_eq!(steer_resp["result"]["steered"], true);

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 4, "method": "session/prompt", "params": { "sessionId": sid, "prompt": "also check errors", "steer": true } }));
        let steer_resp2 = out.wait_for(|m| m["id"] == 4, Duration::from_secs(2));
        assert_eq!(steer_resp2["result"]["steered"], true);

        let queued = captured_steer
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .clone();
        assert_eq!(queued, vec!["focus on tests", "also check errors"]);

        send_json(&tx, json!({ "jsonrpc": "2.0", "id": 5, "method": "session/cancel", "params": { "sessionId": sid } }));
        let _ = out.wait_for(|m| m["id"] == 2, Duration::from_secs(2));
        drop(tx);
        server.join().unwrap();
    }
}
