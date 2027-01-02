use crate::agent_engine::{
    approve_engine_run_inner, cancel_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, AgentEngineState, ApprovalDecision, EngineCapabilities, PermissionMode,
};
use crate::agent_store::AgentStoreState;
use crate::db::{list_ai_agents, valid_ai_team_id, DbState};
use crate::harness::HarnessLock;
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{Manager, State};

static TEAM_RUN_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRun {
    task_id: String,
    agent_id: String,
    run_id: Option<String>,
    session_id: Option<String>,
    status: String,
    approval: Option<Value>,
}

fn policy(permission: &str) -> Result<(PermissionMode, &'static str), String> {
    match permission {
        "Read-only" | "Draft only" | "Local drafts only" => Ok((PermissionMode::Plan, "read_only")),
        "Edit with approval" => Ok((PermissionMode::Manual, "team")),
        _ => Err("Unsupported agent permission".into()),
    }
}

fn read_runs(conn: &Connection, workspace: &str) -> Result<Vec<TeamRun>, String> {
    if !valid_ai_team_id(workspace) {
        return Err("Invalid workspace ID".into());
    }
    let mut stmt = conn.prepare(
        "SELECT task_id, agent_id, run_id, session_id, status FROM ai_team_runs WHERE workspace_id = ?1"
    ).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([workspace], |r| {
            Ok(TeamRun {
                task_id: r.get(0)?,
                agent_id: r.get(1)?,
                run_id: r.get(2)?,
                session_id: r.get(3)?,
                status: r.get(4)?,
                approval: None,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn refresh(
    conn: &Connection,
    engine: &AgentEngineState,
    workspace: &str,
    run: &mut TeamRun,
) -> Result<(), String> {
    if !matches!(
        run.status.as_str(),
        "starting" | "running" | "awaiting_approval" | "cancelling"
    ) {
        return Ok(());
    }
    let snapshot = run
        .run_id
        .as_deref()
        .and_then(|id| poll_engine_run_inner(engine, id).ok())
        .filter(|snap| run.session_id.as_deref() == Some(snap.session_id.as_str()));
    let status = match snapshot {
        Some(snap) => {
            let value = serde_json::to_value(&snap.status).map_err(|e| e.to_string())?;
            let state = value.as_str().ok_or("Invalid engine status")?;
            if let Some(ref approval) = snap.pending_approval {
                run.approval = Some(
                    json!({ "callId": approval.call_id, "summary": crate::secrets::scrub_credential_patterns(&approval.summary),
                    "preview": crate::secrets::scrub_credential_patterns(&approval.args_preview) }),
                );
            }
            if run.status == "cancelling" && !snap.done {
                "cancelling".to_string()
            } else {
                state.to_string()
            }
        }
        // The in-memory engine is gone after a restart. Never replay a task automatically.
        None => "interrupted".to_string(),
    };
    conn.execute(
        "UPDATE ai_team_runs SET status = ?3 WHERE workspace_id = ?1 AND task_id = ?2",
        params![workspace, run.task_id, status],
    )
    .map_err(|e| e.to_string())?;
    run.status = status;
    Ok(())
}

#[tauri::command]
pub fn ai_team_task_list(
    db: State<'_, DbState>,
    engine: State<'_, AgentEngineState>,
    workspace_id: String,
) -> Result<Vec<TeamRun>, String> {
    let _guard = TEAM_RUN_LOCK.lock().map_err(|_| "Team run lock poisoned")?;
    let conn = db.conn.lock().map_err(|_| "db lock poisoned")?;
    let mut runs = read_runs(&conn, &workspace_id)?;
    for run in &mut runs {
        refresh(&conn, &engine, &workspace_id, run)?;
    }
    Ok(runs)
}

fn persist_until_finished(app: tauri::AppHandle, workspace: String, task: String, run_id: String) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let _guard = match TEAM_RUN_LOCK.lock() {
            Ok(g) => g,
            Err(_) => break,
        };
        let db = app.state::<DbState>();
        let engine = app.state::<AgentEngineState>();
        let conn = match db.conn.lock() {
            Ok(c) => c,
            Err(_) => break,
        };
        let mut run = match find_run(&conn, &workspace, &task) {
            Ok(r) => r,
            Err(_) => break,
        };
        if run.run_id.as_deref() != Some(&run_id)
            || refresh(&conn, &engine, &workspace, &mut run).is_err()
            || !matches!(
                run.status.as_str(),
                "running" | "awaiting_approval" | "cancelling"
            )
        {
            break;
        }
    });
}

#[tauri::command]
pub async fn ai_team_task_start(
    app: tauri::AppHandle,
    workspace_id: String,
    agent_id: String,
    task_id: String,
    repo_cwd: String,
) -> Result<TeamRun, String> {
    crate::util::run_blocking(move || {
        let _guard = TEAM_RUN_LOCK.lock().map_err(|_| "Team run lock poisoned")?;
        let db = app.state::<DbState>();
        let engine = app.state::<AgentEngineState>();
        let store = app.state::<AgentStoreState>();
        let harness = app.state::<HarnessLock>();
        let conn = db.conn.lock().map_err(|_| "db lock poisoned")?;
        if !valid_ai_team_id(&workspace_id) || !valid_ai_team_id(&agent_id) || !valid_ai_team_id(&task_id) {
            return Err("Invalid workspace, agent or task ID".into());
        }
        let agents = list_ai_agents(&conn, &workspace_id)?;
        let agent = agents.iter().find(|a| a.id == agent_id).ok_or("Agent not found in workspace")?;
        let kind = if agent.kind == "assistant" { "assistant" } else { "agent" };
        if agents.iter().filter(|a| a.name.trim().eq_ignore_ascii_case(agent.name.trim())
            && (a.kind == "assistant") == (agent.kind == "assistant")).count() != 1 {
            return Err("Agent name must be unique for task assignment".into());
        }
        let tasks = crate::hive::workspace_tasks(&workspace_id)?;
        let matches: Vec<_> = tasks["tasks"].as_array().ok_or("Invalid tasks")?.iter().filter(|t|
            t["id"] == task_id && t["workspaceId"] == workspace_id
            && t["assignee"]["kind"] == kind
            && t["assignee"]["name"].as_str().is_some_and(|n| n.trim().eq_ignore_ascii_case(agent.name.trim()))
        ).collect();
        if matches.len() != 1 || matches[0]["status"] == "done" {
            return Err("Task is missing, completed or not assigned to this agent".into());
        }
        let task = matches[0];
        let model_key = agent.model.as_deref().ok_or("Select a specific agent model first")?;
        let (provider, model) = model_key.split_once("::").ok_or("Select a specific agent model first")?;
        if provider != agent.provider || model.trim().is_empty() {
            return Err("Agent provider and model do not match".into());
        }
        if provider.ends_with("-sub") {
            return Err("Team runs require an API provider with enforced permission gates. Select an API model.".into());
        }
        let (mode, access) = policy(&agent.permissions)?;
        let mut existing = read_runs(&conn, &workspace_id)?.into_iter().find(|r| r.task_id == task_id);
        if let Some(ref mut run) = existing {
            refresh(&conn, &engine, &workspace_id, run)?;
            if !matches!(run.status.as_str(), "failed" | "cancelled" | "interrupted" | "incomplete" | "limited") {
                return Err("Task already has a run".into());
            }
        }
        let title = task["title"].as_str().ok_or("Task title missing")?;
        let description = task["description"].as_str().unwrap_or("");
        let prompt = format!("Task: {title}\n{description}");
        let profile = format!("You are {}. Role: {}.\n{}\nGoal: {}", agent.name, agent.role,
            agent.description.as_deref().unwrap_or(""), agent.goal.as_deref().unwrap_or(""));
        conn.execute(
            "INSERT INTO ai_team_runs (workspace_id, task_id, agent_id, status) VALUES (?1, ?2, ?3, 'starting')
             ON CONFLICT(workspace_id, task_id) DO UPDATE SET agent_id=excluded.agent_id, run_id=NULL, session_id=NULL, status='starting'",
            params![workspace_id, task_id, agent_id]).map_err(|e| e.to_string())?;
        let provider = provider.to_string();
        let model = model.to_string();
        drop(conn);
        let result = start_engine_run_inner(
            &engine, &store, Some(app.clone()), workspace_id.clone(), provider, model, repo_cwd,
            prompt, None, None, None, Some(mode), Some(profile), Some(access.into()), Some(&harness),
            Some(EngineCapabilities { auto_memory: false, mcp_binding: false, plugins_skills: false }),
            None, None, None, None,
        );
        let conn = db.conn.lock().map_err(|_| "db lock poisoned")?;
        match result {
            Ok(handle) => {
                conn.execute("UPDATE ai_team_runs SET run_id=?3, session_id=?4, status='running' WHERE workspace_id=?1 AND task_id=?2",
                    params![workspace_id, task_id, handle.run_id, handle.session_id]).map_err(|e| {
                        let _ = cancel_engine_run_inner(&engine, &handle.run_id);
                        e.to_string()
                    })?;
                persist_until_finished(app.clone(), workspace_id.clone(), task_id.clone(), handle.run_id.clone());
                Ok(TeamRun { task_id, agent_id, run_id: Some(handle.run_id), session_id: Some(handle.session_id), status: "running".into(), approval: None })
            }
            Err(error) => {
                conn.execute("UPDATE ai_team_runs SET status='failed' WHERE workspace_id=?1 AND task_id=?2",
                    params![workspace_id, task_id]).map_err(|e| e.to_string())?;
                Err(error)
            }
        }
    }).await
}

fn find_run(conn: &Connection, workspace: &str, task: &str) -> Result<TeamRun, String> {
    read_runs(conn, workspace)?
        .into_iter()
        .find(|r| r.task_id == task)
        .ok_or_else(|| "Task run not found".into())
}

#[tauri::command]
pub fn ai_team_task_cancel(
    db: State<'_, DbState>,
    engine: State<'_, AgentEngineState>,
    workspace_id: String,
    task_id: String,
) -> Result<(), String> {
    let _guard = TEAM_RUN_LOCK.lock().map_err(|_| "Team run lock poisoned")?;
    let conn = db.conn.lock().map_err(|_| "db lock poisoned")?;
    let mut run = find_run(&conn, &workspace_id, &task_id)?;
    refresh(&conn, &engine, &workspace_id, &mut run)?;
    if !matches!(
        run.status.as_str(),
        "running" | "awaiting_approval" | "cancelling"
    ) {
        return Err("Task run is not active".into());
    }
    cancel_engine_run_inner(&engine, run.run_id.as_deref().ok_or("Missing run ID")?)?;
    conn.execute(
        "UPDATE ai_team_runs SET status='cancelling' WHERE workspace_id=?1 AND task_id=?2",
        params![workspace_id, task_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn ai_team_task_approve(
    db: State<'_, DbState>,
    engine: State<'_, AgentEngineState>,
    workspace_id: String,
    task_id: String,
    call_id: String,
    approve: bool,
) -> Result<(), String> {
    let _guard = TEAM_RUN_LOCK.lock().map_err(|_| "Team run lock poisoned")?;
    let conn = db.conn.lock().map_err(|_| "db lock poisoned")?;
    let run = find_run(&conn, &workspace_id, &task_id)?;
    let id = run.run_id.as_deref().ok_or("Missing run ID")?;
    let snap = poll_engine_run_inner(&engine, id)?;
    if run.session_id.as_deref() != Some(snap.session_id.as_str())
        || snap.pending_approval.as_ref().map(|a| a.call_id.as_str()) != Some(call_id.as_str())
    {
        return Err("Approval is no longer pending".into());
    }
    approve_engine_run_inner(
        &engine,
        id,
        &call_id,
        if approve {
            ApprovalDecision::Approve
        } else {
            ApprovalDecision::Deny
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn permissions_never_grant_bypass() {
        assert_eq!(policy("Read-only").unwrap().0, PermissionMode::Plan);
        assert_eq!(policy("Draft only").unwrap().1, "read_only");
        assert_eq!(
            policy("Edit with approval").unwrap().0,
            PermissionMode::Manual
        );
        assert!(policy("Bypass").is_err());
    }

    #[test]
    fn missing_runtime_is_interrupted_and_scoped() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE ai_team_runs(workspace_id TEXT, task_id TEXT, agent_id TEXT, run_id TEXT, session_id TEXT, status TEXT);
            INSERT INTO ai_team_runs VALUES ('company','t','a','gone','s','running');").unwrap();
        let mut run = read_runs(&conn, "company").unwrap().pop().unwrap();
        refresh(&conn, &AgentEngineState::default(), "company", &mut run).unwrap();
        assert_eq!(run.status, "interrupted");
        assert_eq!(run.session_id.as_deref(), Some("s"));
        assert!(read_runs(&conn, "personal").unwrap().is_empty());
        assert!(read_runs(&conn, "../company").is_err());
    }
}
