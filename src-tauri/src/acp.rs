//! Native Agent Client Protocol (ACP) JSON-RPC 2.0 server over stdio.
//!
//! Enables editors (Zed, Neovim, JetBrains, VS Code) to drive KOVA's Rust engine
//! directly using JSON-RPC 2.0 over stdin/stdout with NDJSON or Content-Length framing,
//! without any extra dependencies.

use crate::agent_engine::{
    cancel_engine_run_inner, poll_engine_run_inner, start_engine_run_inner, AgentEngineState,
    EngineRunStatus, PermissionMode,
};
use crate::agent_store::{create_session, get_session, list_events, AgentStoreState};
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

/// Custom ACP error codes.
const SESSION_NOT_FOUND: i64 = -32001;
const MAX_ACP_FRAME_SIZE: usize = 16 * 1024 * 1024;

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

fn write_json_line<W: Write + ?Sized>(writer: &mut W, val: &Value) -> Result<(), String> {
    let line = serde_json::to_string(val).map_err(|e| format!("serialize failed: {e}"))?;
    writer
        .write_all(line.as_bytes())
        .and_then(|_| writer.write_all(b"\n"))
        .and_then(|_| writer.flush())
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

/// Dispatches a parsed JSON-RPC request against the session state, store, and
/// engine, writing zero or more JSON-RPC responses to `writer`.
fn handle_request(
    msg: Value,
    sessions: &mut HashMap<String, AcpSession>,
    session_seq: &mut u64,
    store: Option<&AgentStoreState>,
    engine: Option<&AgentEngineState>,
    writer: &mut dyn Write,
) -> Result<(), String> {
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        write_json_line(
            writer,
            &jsonrpc_err(id, JSONRPC_INVALID_REQUEST, "Missing method"),
        )?;
        return Ok(());
    };
    let params = msg.get("params");

    match method {
        "initialize" => {
            write_json_line(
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
            *session_seq += 1;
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
                    workspace_id: "acp".to_string(),
                    cwd,
                    provider,
                    model,
                    permission_mode,
                    effort,
                    active_run_id: None,
                },
            );
            write_json_line(writer, &jsonrpc_ok(id, json!({ "sessionId": sid })))?;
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
                write_json_line(writer, &jsonrpc_ok(id, json!({ "cancelled": true })))?;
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
                write_json_line(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "sessionId is required"),
                )?;
                return Ok(());
            }
            let Some(st) = store else {
                write_json_line(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "No store available"),
                )?;
                return Ok(());
            };
            let Ok(guard) = st.0.lock() else {
                write_json_line(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "Store lock poisoned"),
                )?;
                return Ok(());
            };
            let conn = &*guard;
            match get_session(conn, &session_id) {
                Ok(session) => {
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
                    sessions.insert(
                        session.id.clone(),
                        AcpSession {
                            workspace_id: session.workspace_id.clone(),
                            cwd: PathBuf::from(&session.repo_cwd),
                            provider: Some(session.provider_id.clone()),
                            model: Some(session.model.clone()),
                            permission_mode: None,
                            effort: None,
                            active_run_id: None,
                        },
                    );
                    write_json_line(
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
                    write_json_line(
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
            if sid.is_empty() || raw_prompt.is_empty() {
                write_json_line(
                    writer,
                    &jsonrpc_err(
                        id,
                        JSONRPC_INVALID_PARAMS,
                        "sessionId and prompt are required",
                    ),
                )?;
                return Ok(());
            }
            let Some(sess) = sessions.get_mut(&sid) else {
                write_json_line(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "Unknown sessionId"),
                )?;
                return Ok(());
            };
            let (Some(st), Some(eng)) = (store, engine) else {
                write_json_line(
                    writer,
                    &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, "Engine runtime unavailable"),
                )?;
                return Ok(());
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
                sess.workspace_id.clone(),
                provider,
                model,
                repo_cwd,
                prompt_text,
                Some(sid.clone()),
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
            );
            let run_id = match started {
                Ok(snap) => {
                    sess.active_run_id = Some(snap.run_id.clone());
                    snap.run_id
                }
                Err(e) => {
                    write_json_line(writer, &jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, &e))?;
                    return Ok(());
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
                            )?;
                        }
                        if snap.tool_calls.len() > sent_tools {
                            for tc in &snap.tool_calls[sent_tools..] {
                                write_json_line(
                                    writer,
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
                writer,
                &jsonrpc_ok(id, json!({ "stopReason": stop_reason })),
            )?;
        }
        _ => {
            write_json_line(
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

pub(crate) fn run_acp_with_io<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    store: Option<&AgentStoreState>,
    engine: Option<&AgentEngineState>,
) -> Result<(), String> {
    let mut sessions: HashMap<String, AcpSession> = HashMap::new();
    let mut session_seq: u64 = 0;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];

    let result = (|| -> Result<(), String> {
        loop {
            let n = reader
                .read(&mut chunk)
                .map_err(|e| format!("stdin read failed: {e}"))?;
            if n == 0 {
                break; // EOF
            }
            buf.extend_from_slice(&chunk[..n]);
            loop {
                match next_jsonrpc_frame(&mut buf) {
                    FrameResult::Request(msg) => {
                        handle_request(
                            msg,
                            &mut sessions,
                            &mut session_seq,
                            store,
                            engine,
                            &mut writer,
                        )?;
                    }
                    FrameResult::Invalid => {
                        write_json_line(
                            &mut writer,
                            &jsonrpc_err(Value::Null, JSONRPC_PARSE_ERROR, "Parse error"),
                        )?;
                    }
                    FrameResult::Incomplete => break, // need more bytes
                }
            }
        }
        Ok(())
    })();
    if let Some(engine) = engine {
        for session in sessions.values() {
            if let Some(run_id) = &session.active_run_id {
                let _ = cancel_engine_run_inner(engine, run_id);
            }
        }
    }
    result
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
        assert!(lines[1]["result"]["sessionId"]
            .as_str()
            .unwrap()
            .starts_with("acp-"));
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
}
