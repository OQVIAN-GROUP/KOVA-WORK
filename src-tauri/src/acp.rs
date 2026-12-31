//! Native Agent Client Protocol (ACP) JSON-RPC 2.0 server over stdio.
//!
//! Enables editors (Zed, Neovim, JetBrains, VS Code) to drive KOVA's Rust engine
//! directly using newline-delimited JSON-RPC 2.0 without any extra dependencies.

use crate::agent_engine::{
    cancel_engine_run_inner, poll_engine_run_inner, start_engine_run_inner, AgentEngineState,
    EngineRunStatus, PermissionMode,
};
use crate::agent_store::{create_session, AgentStoreState};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::Duration;

const JSONRPC_PARSE_ERROR: i64 = -32700;
const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const JSONRPC_INVALID_PARAMS: i64 = -32602;
const JSONRPC_INTERNAL_ERROR: i64 = -32603;

#[derive(Clone, Debug)]
struct AcpSession {
    cwd: PathBuf,
    provider: Option<String>,
    model: Option<String>,
    permission_mode: Option<PermissionMode>,
    effort: Option<String>,
    active_run_id: Option<String>,
}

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

fn write_json_line<W: Write>(writer: &mut W, val: &Value) -> Result<(), String> {
    let line = serde_json::to_string(val).map_err(|e| format!("serialize failed: {e}"))?;
    writer
        .write_all(line.as_bytes())
        .and_then(|_| writer.write_all(b"\n"))
        .and_then(|_| writer.flush())
        .map_err(|e| format!("write failed: {e}"))
}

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

pub(crate) fn run_acp_with_io<R: BufRead, W: Write>(
    reader: R,
    mut writer: W,
    store: Option<&AgentStoreState>,
    engine: Option<&AgentEngineState>,
) -> Result<(), String> {
    let mut sessions: HashMap<String, AcpSession> = HashMap::new();
    let mut session_seq: u64 = 0;

    for line_res in reader.lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(e) => return Err(format!("stdin read failed: {e}")),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                write_json_line(&mut writer, &jsonrpc_err(Value::Null, JSONRPC_PARSE_ERROR, "Parse error"))?;
                continue;
            }
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            write_json_line(
                &mut writer,
                &jsonrpc_err(id, JSONRPC_INVALID_REQUEST, "Missing method"),
            )?;
            continue;
        };
        let params = msg.get("params");

        match method {
            "initialize" => {
                write_json_line(
                    &mut writer,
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
                let permission_mode = parse_perm_mode_opt(
                    params
                        .and_then(|p| p.get("permissionMode"))
                        .and_then(Value::as_str),
                );
                let effort = params
                    .and_then(|p| p.get("effort"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                session_seq += 1;
                let sid = if let Some(st) = store {
                    if let Ok(conn) = st.0.lock() {
                        create_session(
                            &conn,
                            "default",
                            "ACP Session",
                            &cwd.to_string_lossy(),
                            provider.as_deref().unwrap_or("openai-api"),
                            model.as_deref().unwrap_or(""),
                        )
                        .map(|s| s.id)
                        .unwrap_or_else(|_| format!("acp-{session_seq}"))
                    } else {
                        format!("acp-{session_seq}")
                    }
                } else {
                    format!("acp-{session_seq}")
                };
                sessions.insert(
                    sid.clone(),
                    AcpSession {
                        cwd,
                        provider,
                        model,
                        permission_mode,
                        effort,
                        active_run_id: None,
                    },
                );
                write_json_line(&mut writer, &jsonrpc_ok(id, json!({ "sessionId": sid })))?;
            }
            "session/cancel" => {
                let sid = params
                    .and_then(|p| p.get("sessionId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let (Some(sess), Some(eng)) = (sessions.get_mut(sid), engine) {
                    if let Some(run_id) = sess.active_run_id.take() {
                        let _ = cancel_engine_run_inner(eng, &run_id);
                    }
                }
                if !id.is_null() {
                    write_json_line(&mut writer, &jsonrpc_ok(id, json!({ "cancelled": true })))?;
                }
            }
            "session/prompt" => {
                let sid = params
                    .and_then(|p| p.get("sessionId"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let prompt_text = extract_prompt_text(params.and_then(|p| p.get("prompt")));
                if sid.is_empty() || prompt_text.is_empty() {
                    write_json_line(
                        &mut writer,
                        &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "sessionId and prompt are required"),
                    )?;
                    continue;
                }
                let Some(sess) = sessions.get_mut(&sid) else {
                    write_json_line(
                        &mut writer,
                        &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "Unknown sessionId"),
                    )?;
                    continue;
                };
                let (Some(st), Some(eng)) = (store, engine) else {
                    write_json_line(
                        &mut writer,
                        &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "Engine runtime unavailable"),
                    )?;
                    continue;
                };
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
                    "acp".to_string(),
                    provider,
                    model,
                    repo_cwd,
                    prompt_text,
                    Some(sid.clone()),
                    None,
                    None,
                    sess.permission_mode,
                    None,
                    None,
                    None,
                    None,
                    sess.effort.clone(),
                    None,
                    None,
                    None,
                );
                let run_id = match started {
                    Ok(snap) => {
                        sess.active_run_id = Some(snap.run_id.clone());
                        snap.run_id
                    }
                    Err(e) => {
                        write_json_line(&mut writer, &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e))?;
                        continue;
                    }
                };
                let mut sent_len = 0usize;
                let mut sent_tools = 0usize;
                let stop_reason = loop {
                    match poll_engine_run_inner(eng, &run_id) {
                        Ok(snap) => {
                            if snap.text.len() > sent_len {
                                let delta = &snap.text[sent_len..];
                                sent_len = snap.text.len();
                                write_json_line(
                                    &mut writer,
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
                                )?;
                            }
                            if snap.tool_calls.len() > sent_tools {
                                for tc in &snap.tool_calls[sent_tools..] {
                                    write_json_line(
                                        &mut writer,
                                        &json!({
                                            "jsonrpc": "2.0",
                                            "method": "session/update",
                                            "params": {
                                                "sessionId": sid,
                                                "update": {
                                                    "sessionUpdate": "tool_call_update",
                                                    "toolCallId": tc.call_id,
                                                    "title": tc.summary,
                                                    "status": if tc.running { "in_progress" } else if tc.ok { "completed" } else { "failed" }
                                                }
                                            }
                                        }),
                                    )?;
                                }
                                sent_tools = snap.tool_calls.len();
                            }
                            if snap.done {
                                break match snap.status {
                                    EngineRunStatus::Cancelled => "cancelled",
                                    EngineRunStatus::Limited => "max_tokens",
                                    _ => "end_turn",
                                };
                            }
                        }
                        Err(_) => break "end_turn",
                    }
                    std::thread::sleep(Duration::from_millis(50));
                };
                if let Some(s) = sessions.get_mut(&sid) {
                    s.active_run_id = None;
                }
                write_json_line(
                    &mut writer,
                    &jsonrpc_ok(id, json!({ "stopReason": stop_reason })),
                )?;
            }
            _ => {
                write_json_line(
                    &mut writer,
                    &jsonrpc_err(id, JSONRPC_METHOD_NOT_FOUND, &format!("Method not found: {method}")),
                )?;
            }
        }
    }
    Ok(())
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
    match run_acp_with_io(stdin.lock(), stdout.lock(), Some(&store), Some(&engine)) {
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
        assert!(lines[1]["result"]["sessionId"].as_str().unwrap().starts_with("acp-"));
        assert_eq!(lines[2]["error"]["code"], JSONRPC_METHOD_NOT_FOUND);
        assert_eq!(lines[3]["error"]["code"], JSONRPC_PARSE_ERROR);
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
}
