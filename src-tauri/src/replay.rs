//! Deterministic offline record/replay harness for hash-chained SQLite sessions.
//!
//! Exports a session's event log into a structured `SessionRecording` and
//! replays it deterministically through KOVA's permission policy and compaction
//! stages with zero API cost.

use crate::agent_engine::middleware::{MiddlewareAction, MiddlewareChain, TurnMiddlewareState};
use crate::agent_engine::{
    compact_messages_to_budget, prune_stale_tool_outputs, PermissionMode,
};
use crate::agent_store::{get_session, list_events, verify_session_chain};
use crate::agent_exec::ApiProtocol;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordedToolCall {
    pub name: String,
    pub args: Value,
    pub output: String,
    pub ok: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordedTurn {
    pub turn_index: usize,
    pub user_prompt: String,
    pub assistant_text: String,
    pub tool_calls: Vec<RecordedToolCall>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecording {
    pub session_id: String,
    pub workspace_id: String,
    pub title: String,
    pub provider_id: String,
    pub model: String,
    pub chain_verified: bool,
    pub events_count: usize,
    pub turns: Vec<RecordedTurn>,
}

#[derive(Clone, Debug)]
pub struct ReplayConfig {
    pub permission_mode: PermissionMode,
    pub compact_budget_bytes: Option<usize>,
}

impl Default for ReplayConfig {
    fn default() -> Self {
        Self {
            permission_mode: PermissionMode::Ask,
            compact_budget_bytes: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayReport {
    pub session_id: String,
    pub chain_verified: bool,
    pub total_turns: usize,
    pub total_tool_calls: usize,
    pub approval_required_calls: Vec<String>,
    pub untrusted_tainted_turn: Option<usize>,
    pub compaction_before_bytes: usize,
    pub compaction_after_bytes: usize,
    pub compaction_bytes_saved: usize,
    #[serde(default)]
    pub doom_loop_alerts: Vec<String>,
}

/// Exports a hash-chained session from SQLite into a portable `SessionRecording`.
pub fn export_session_recording(
    conn: &Connection,
    session_id: &str,
) -> Result<SessionRecording, String> {
    let sess = get_session(conn, session_id)?;
    let verification = verify_session_chain(conn, session_id)?;
    let events = list_events(conn, session_id)?;
    let events_count = events.len();

    let mut turns: Vec<RecordedTurn> = Vec::new();
    let mut current: Option<RecordedTurn> = None;

    for ev in events {
        let payload: Value = serde_json::from_str(&ev.payload_json).unwrap_or(Value::Null);
        match ev.event_type.as_str() {
            "user_prompt" | "user" => {
                if let Some(t) = current.take() {
                    turns.push(t);
                }
                let prompt = payload
                    .get("prompt")
                    .or_else(|| payload.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                current = Some(RecordedTurn {
                    turn_index: turns.len(),
                    user_prompt: prompt,
                    assistant_text: String::new(),
                    tool_calls: Vec::new(),
                });
            }
            "assistant_text" | "assistant" => {
                let text = payload
                    .get("text")
                    .or_else(|| payload.get("content"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let turn = current.get_or_insert_with(|| RecordedTurn {
                    turn_index: turns.len(),
                    user_prompt: String::new(),
                    assistant_text: String::new(),
                    tool_calls: Vec::new(),
                });
                turn.assistant_text.push_str(text);
            }
            "tool_call" | "tool_result" => {
                let name = payload
                    .get("name")
                    .or_else(|| payload.get("tool"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let args = payload.get("args").cloned().unwrap_or(Value::Null);
                let output = payload
                    .get("output")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(true);
                let turn = current.get_or_insert_with(|| RecordedTurn {
                    turn_index: turns.len(),
                    user_prompt: String::new(),
                    assistant_text: String::new(),
                    tool_calls: Vec::new(),
                });
                turn.tool_calls.push(RecordedToolCall {
                    name,
                    args,
                    output,
                    ok,
                });
            }
            _ => {}
        }
    }
    if let Some(t) = current {
        turns.push(t);
    }

    Ok(SessionRecording {
        session_id: sess.id,
        workspace_id: sess.workspace_id,
        title: sess.title,
        provider_id: sess.provider_id,
        model: sess.model,
        chain_verified: verification.ok,
        events_count,
        turns,
    })
}

/// Replays a `SessionRecording` deterministically offline through permission
/// policy checks and optional context compaction budgets.
pub fn replay_session_offline(recording: &SessionRecording, cfg: &ReplayConfig) -> ReplayReport {
    let mut approval_required_calls = Vec::new();
    let mut doom_loop_alerts = Vec::new();
    let mut chain = MiddlewareChain::default_for_run();
    let mut state = TurnMiddlewareState::new(cfg.permission_mode);
    let mut total_tool_calls = 0usize;
    let mut messages: Vec<Value> = Vec::new();

    for turn in &recording.turns {
        state.turn_index = turn.turn_index;
        if !turn.user_prompt.is_empty() {
            messages.push(json!({ "role": "user", "content": turn.user_prompt }));
        }
        for tc in &turn.tool_calls {
            total_tool_calls += 1;
            let actions = chain.run_before_tool_call(&mut state, &tc.name, &tc.args.to_string());
            for action in actions {
                match action {
                    MiddlewareAction::RequireApproval { .. } => {
                        approval_required_calls.push(format!("turn{}:{}", turn.turn_index, tc.name));
                    }
                    MiddlewareAction::InjectSteering(msg) => {
                        doom_loop_alerts.push(format!("turn{}:steer:{msg}", turn.turn_index));
                    }
                    MiddlewareAction::Abort { reason } => {
                        doom_loop_alerts.push(format!("turn{}:abort:{reason}", turn.turn_index));
                    }
                    _ => {}
                }
            }
            let _ = chain.run_after_tool_call(&mut state, &tc.name, tc.ok);
            if !tc.output.is_empty() {
                messages.push(json!({ "role": "tool", "content": tc.output }));
            }
        }
        if !turn.assistant_text.is_empty() {
            messages.push(json!({ "role": "assistant", "content": turn.assistant_text }));
        }
    }

    let compaction_before_bytes: usize = messages.iter().map(|m| m.to_string().len()).sum();
    let compaction_after_bytes = if let Some(budget) = cfg.compact_budget_bytes {
        prune_stale_tool_outputs(ApiProtocol::OpenAiCompat, &mut messages, 2, 256);
        compact_messages_to_budget(ApiProtocol::OpenAiCompat, &mut messages, budget);
        messages.iter().map(|m| m.to_string().len()).sum()
    } else {
        compaction_before_bytes
    };

    ReplayReport {
        session_id: recording.session_id.clone(),
        chain_verified: recording.chain_verified,
        total_turns: recording.turns.len(),
        total_tool_calls,
        approval_required_calls,
        untrusted_tainted_turn: state.untrusted_tainted_turn,
        compaction_before_bytes,
        compaction_after_bytes,
        compaction_bytes_saved: compaction_before_bytes.saturating_sub(compaction_after_bytes),
        doom_loop_alerts,
    }
}

#[tauri::command]
pub fn engine_session_export_recording(
    store: tauri::State<'_, crate::agent_store::AgentStoreState>,
    session_id: String,
) -> Result<SessionRecording, String> {
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    export_session_recording(&conn, &session_id)
}

#[tauri::command]
pub fn engine_session_replay(
    store: tauri::State<'_, crate::agent_store::AgentStoreState>,
    session_id: String,
    permission_mode: Option<PermissionMode>,
    compact_budget_bytes: Option<usize>,
) -> Result<ReplayReport, String> {
    let conn = store.0.lock().map_err(|_| "store lock poisoned")?;
    let recording = export_session_recording(&conn, &session_id)?;
    Ok(replay_session_offline(
        &recording,
        &ReplayConfig {
            permission_mode: permission_mode.unwrap_or(PermissionMode::Ask),
            compact_budget_bytes,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_store::{append_event, create_session, AgentStoreState};

    #[test]
    fn replay_exports_verifies_chain_audits_policy_and_measures_compaction() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let sid = {
            let conn = store.0.lock().unwrap();
            let s = create_session(&conn, "ws1", "Replay Demo", ".", "openai-api", "gpt-4o").unwrap();
            append_event(&conn, &s.id, "user_prompt", r#"{"prompt":"fetch docs"}"#).unwrap();
            append_event(
                &conn,
                &s.id,
                "tool_result",
                &json!({ "name": "web_fetch", "output": "x".repeat(4000), "ok": true }).to_string(),
            )
            .unwrap();
            append_event(&conn, &s.id, "assistant_text", r#"{"text":"got docs"}"#).unwrap();
            append_event(&conn, &s.id, "user_prompt", r#"{"prompt":"edit file"}"#).unwrap();
            append_event(
                &conn,
                &s.id,
                "tool_result",
                r#"{"name":"run_command","output":"ok","ok":true}"#,
            )
            .unwrap();
            append_event(&conn, &s.id, "assistant_text", r#"{"text":"done"}"#).unwrap();
            s.id
        };

        let conn = store.0.lock().unwrap();
        let rec = export_session_recording(&conn, &sid).unwrap();
        assert!(rec.chain_verified);
        assert_eq!(rec.turns.len(), 2);

        let report = replay_session_offline(
            &rec,
            &ReplayConfig {
                permission_mode: PermissionMode::AcceptEdits,
                compact_budget_bytes: Some(800),
            },
        );
        assert_eq!(report.total_tool_calls, 2);
        assert_eq!(report.untrusted_tainted_turn, Some(0));
        // After web_fetch tainted the session, run_command requires approval in AcceptEdits.
        assert!(report
            .approval_required_calls
            .contains(&"turn1:run_command".to_string()));
        assert!(report.compaction_bytes_saved > 0);
    }

    #[test]
    fn replay_flags_tampered_hash_chain() {
        let store = AgentStoreState::open_in_memory().unwrap();
        let sid = {
            let conn = store.0.lock().unwrap();
            let s = create_session(&conn, "ws1", "Tamper Demo", ".", "openai-api", "gpt-4o").unwrap();
            append_event(&conn, &s.id, "user_prompt", r#"{"prompt":"hi"}"#).unwrap();
            conn.execute(
                "UPDATE agent_events SET payload_json = ?1 WHERE session_id = ?2",
                rusqlite::params![r#"{"prompt":"tampered"}"#, s.id],
            )
            .unwrap();
            s.id
        };
        let conn = store.0.lock().unwrap();
        let rec = export_session_recording(&conn, &sid).unwrap();
        assert!(!rec.chain_verified);
    }

    #[test]
    fn replay_detects_doom_loop_via_middleware_chain() {
        let rec = SessionRecording {
            session_id: "doom-test".into(),
            workspace_id: "ws1".into(),
            title: "Loop test".into(),
            provider_id: "openai-api".into(),
            model: "test".into(),
            chain_verified: true,
            events_count: 3,
            turns: vec![RecordedTurn {
                turn_index: 0,
                user_prompt: "check file".into(),
                assistant_text: String::new(),
                tool_calls: (0..3)
                    .map(|_| RecordedToolCall {
                        name: "read_file".into(),
                        args: json!({ "path": "same.rs" }),
                        output: "ok".into(),
                        ok: true,
                    })
                    .collect(),
            }],
        };
        let report = replay_session_offline(&rec, &ReplayConfig::default());
        assert_eq!(report.doom_loop_alerts.len(), 1);
        assert!(report.doom_loop_alerts[0].contains("steer"));
    }
}
