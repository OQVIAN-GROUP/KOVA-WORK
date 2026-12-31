#![allow(clippy::items_after_test_module)]
//! Isolated child-loop execution for the `spawn_subagent` tool (`execute: true`, Issue #429).
//!
//! `spawn_subagent` used to ignore its `execute` flag and only returned a static
//! context packet. When `execute: true` this module runs a bounded child
//! `run_agent_loop`:
//! - its own clean message history (the child only ever sees the task prompt);
//! - a read-only tool tier (schemas filtered to read-only tools + Plan-mode
//!   execution gate) and an optional persona tool allow-list;
//! - a turn cap (`maxTurns`, 1..=8, default 8);
//! - a wall-clock timeout (`timeoutSecs`, 5..=600, default 180) enforced by a
//!   watcher thread that flips the child's cancellation flag;
//! - cancellation propagation from the parent run (the parent's cancel flag is
//!   observed before every child model call and by the watcher);
//! - a recursion cap (`SUBAGENT_EXEC_MAX_DEPTH`) so a child cannot spawn
//!   another executing child.
//!
//! The child uses no store, so it writes no events into the parent session.

use crate::agent_engine::{
    run_agent_loop_with_options, ApprovalDecision, EngineRunSnapshot, EngineRunStatus, LoopOptions,
    PermissionMode, TurnResponse, MAX_RUN_TOTAL_TOKENS,
};
use crate::agent_exec::ApiProtocol;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const SUBAGENT_EXEC_MAX_TURNS: usize = 8;
pub(crate) const SUBAGENT_WORKTREE_DEFAULT_TURNS: usize = 16;
pub(crate) const SUBAGENT_WORKTREE_MAX_TURNS: usize = 24;
pub(crate) const SUBAGENT_EXEC_DEFAULT_TIMEOUT_SECS: u64 = 180;
pub(crate) const SUBAGENT_EXEC_MIN_TIMEOUT_SECS: u64 = 5;
pub(crate) const SUBAGENT_EXEC_MAX_TIMEOUT_SECS: u64 = 600;
pub(crate) const SUBAGENT_EXEC_MAX_DEPTH: usize = 1;
const SUMMARY_MAX_CHARS: usize = 4_000;

/// Why a nested `spawn_subagent` execution is refused.
pub(crate) const SUBAGENT_NESTED_LIMIT_ERROR: &str =
    "nested spawn_subagent execution is not allowed (max depth 1); collect context with execute: false or finish the current subtask first";

/// Parent-run model endpoint info needed to call the model for a child loop.
/// Built by the engine worker from the active run; `depth` starts at 0 for the
/// top-level run and increments for every child loop.
#[derive(Clone, Debug)]
pub(crate) struct SubagentExecCtx {
    pub protocol: ApiProtocol,
    pub base_url: String,
    pub model: String,
    pub secret: Option<String>,
    pub key_label: String,
    pub provider_label: String,
    pub effort: Option<String>,
    pub depth: usize,
}

impl SubagentExecCtx {
    pub(crate) fn new(
        protocol: ApiProtocol,
        base_url: String,
        model: String,
        secret: Option<String>,
        key_label: String,
        provider_label: String,
        effort: Option<String>,
    ) -> Self {
        Self {
            protocol,
            base_url,
            model,
            secret,
            key_label,
            provider_label,
            effort,
            depth: 0,
        }
    }

    /// Context for the child run started from this context (depth + 1).
    pub(crate) fn child(&self) -> Self {
        Self {
            depth: self.depth + 1,
            ..self.clone()
        }
    }

    /// True when this context is still allowed to start an executing child.
    pub(crate) fn can_spawn_executing_child(&self) -> bool {
        self.depth < SUBAGENT_EXEC_MAX_DEPTH
    }
}

/// Bounds applied to one executing child loop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SubagentLimits {
    pub max_turns: usize,
    pub timeout: Duration,
}

impl Default for SubagentLimits {
    fn default() -> Self {
        Self {
            max_turns: SUBAGENT_EXEC_MAX_TURNS,
            timeout: Duration::from_secs(SUBAGENT_EXEC_DEFAULT_TIMEOUT_SECS),
        }
    }
}

impl SubagentLimits {
    /// Reads optional `maxTurns` / `timeoutSecs` tool arguments, clamped to the
    /// subagent bounds (1..=8 turns, 5..=600 seconds).
    pub(crate) fn from_args(args: &Value) -> Self {
        let mut limits = Self::default();
        if let Some(n) = args.get("maxTurns").and_then(Value::as_u64) {
            limits.max_turns = (n as usize).clamp(1, SUBAGENT_EXEC_MAX_TURNS);
        }
        if let Some(n) = args.get("timeoutSecs").and_then(Value::as_u64) {
            limits.timeout = Duration::from_secs(
                n.clamp(
                    SUBAGENT_EXEC_MIN_TIMEOUT_SECS,
                    SUBAGENT_EXEC_MAX_TIMEOUT_SECS,
                ),
            );
        }
        limits
    }

    /// Like `from_args`, but grants isolated code-writing worktree subagents a
    /// higher turn budget (default 16, max 24).
    pub(crate) fn from_args_for_mode(args: &Value, write_isolated: bool) -> Self {
        if !write_isolated {
            return Self::from_args(args);
        }
        let mut limits = Self {
            max_turns: SUBAGENT_WORKTREE_DEFAULT_TURNS,
            timeout: Duration::from_secs(SUBAGENT_EXEC_DEFAULT_TIMEOUT_SECS),
        };
        if let Some(n) = args.get("maxTurns").and_then(Value::as_u64) {
            limits.max_turns = (n as usize).clamp(1, SUBAGENT_WORKTREE_MAX_TURNS);
        }
        if let Some(n) = args.get("timeoutSecs").and_then(Value::as_u64) {
            limits.timeout = Duration::from_secs(
                n.clamp(
                    SUBAGENT_EXEC_MIN_TIMEOUT_SECS,
                    SUBAGENT_EXEC_MAX_TIMEOUT_SECS,
                ),
            );
        }
        limits
    }

    pub(crate) fn timeout_secs(&self) -> u64 {
        self.timeout.as_secs()
    }
}

/// System prompt for the isolated child loop: either read-only researcher or
/// git-worktree isolated code writer, optional persona instructions, optional
/// tool allow-list, never interactive.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn build_child_system_prompt(
    persona_name: Option<&str>,
    persona_prompt: Option<&str>,
    tool_allowlist: Option<&[String]>,
) -> String {
    build_child_system_prompt_for_mode(persona_name, persona_prompt, tool_allowlist, false)
}

pub(crate) fn build_child_system_prompt_for_mode(
    persona_name: Option<&str>,
    persona_prompt: Option<&str>,
    tool_allowlist: Option<&[String]>,
    write_isolated: bool,
) -> String {
    let base = if write_isolated {
        "You are KOVA's isolated subagent running inside a dedicated git worktree. \
         You may read, write, edit files, and run verification commands strictly inside your assigned worktree \
         without modifying the parent branch. Do not spawn nested subagents or ask the user questions. \
         Finish with a concise summary listing exact files changed and verification results."
    } else {
        "You are KOVA's isolated read-only subagent. Complete the assigned task using only read-only tools \
         (reading files, searching, diagnostics, git status/diff, web and MCP reads). \
         You cannot edit files, run shell commands, or ask the user questions; never claim you changed anything. \
         If the task requires code changes, report the exact files, lines and suggested edits instead. \
         Finish with a concise, self-contained summary of your findings for the parent agent."
    };
    let mut parts = vec![base.to_string()];
    if let Some(name) = persona_name.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("# Subagent persona: {name}"));
    }
    if let Some(prompt) = persona_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        let capped: String = prompt.chars().take(16_000).collect();
        parts.push(capped);
    }
    if let Some(allow) = tool_allowlist.filter(|l| !l.is_empty()) {
        parts.push(format!(
            "Allowed tools for this subagent: {}. Calls to any other tool are blocked.",
            allow.join(", ")
        ));
    }
    parts.join("\n\n")
}

/// Collects a compact summary of changes made inside an isolated git worktree.
pub(crate) fn collect_worktree_change_summary(worktree_path: &Path) -> Value {
    let status_out = crate::util::no_window(std::process::Command::new("git"))
        .args(["status", "--porcelain"])
        .current_dir(worktree_path)
        .output();
    let changed_files: Vec<String> = status_out
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(ToString::to_string)
                .take(100)
                .collect()
        })
        .unwrap_or_default();
    let diff_stat = crate::util::no_window(std::process::Command::new("git"))
        .args(["diff", "--stat"])
        .current_dir(worktree_path)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    json!({
        "changedFiles": changed_files,
        "diffStat": diff_stat,
    })
}

/// Removes an isolated git worktree automatically when the subagent made zero changes.
/// Preserves the worktree (and returns `false`) whenever any file was created or modified.
pub(crate) fn cleanup_worktree_if_clean(
    repo_root: &Path,
    worktree_path: &Path,
    task_id: &str,
    changes: &Value,
) -> bool {
    let no_files = changes
        .get("changedFiles")
        .and_then(Value::as_array)
        .is_some_and(|a| a.is_empty());
    let no_diff = changes
        .get("diffStat")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .is_empty();
    if !(no_files && no_diff) {
        return false;
    }
    if crate::harness::harness_worktree_remove_blocking(
        task_id.to_string(),
        Some(repo_root.to_string_lossy().to_string()),
        Some(true),
    )
    .is_ok()
    {
        return true;
    }
    let removed = crate::util::no_window(std::process::Command::new("git"))
        .args(["worktree", "remove", "--force"])
        .arg(worktree_path)
        .current_dir(repo_root)
        .status()
        .is_ok_and(|s| s.success());
    if removed {
        let _ = crate::util::no_window(std::process::Command::new("git"))
            .args(["worktree", "prune"])
            .current_dir(repo_root)
            .status();
    }
    removed
}

/// Safely applies an isolated subagent worktree back into the parent repository.
/// Refuses to run when the parent working tree is dirty (uncommitted changes) and
/// aborts cleanly (running `git merge --abort`) when the merge conflicts, leaving
/// no half-merged state behind.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn subagent_apply_worktree(
    repo_root: &Path,
    branch: &str,
    squash: bool,
) -> Result<Value, String> {
    crate::agent_engine::worktree_merge_back_inner(repo_root, branch, squash)
}

/// Runs the bounded child loop and returns its final snapshot.
///
/// `call_model(system_prompt, messages, child_cancel)` performs one model turn;
/// the real caller dispatches HTTP with `ToolTier::ReadOnly`, tests inject a
/// scripted closure. Returns `Err("Subagent timed out ...")` on timeout,
/// `Err("Subagent cancelled ...")` when the parent run was cancelled, and
/// propagates model/provider errors otherwise.
#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn run_subagent_child_loop<F>(
    protocol: ApiProtocol,
    repo_root: &Path,
    workspace_id: &str,
    session_id: &str,
    task: &str,
    system_prompt: &str,
    limits: SubagentLimits,
    parent_cancelled: &AtomicBool,
    ctx: Option<&SubagentExecCtx>,
    tool_allowlist: Option<&[String]>,
    call_model: F,
) -> Result<EngineRunSnapshot, String>
where
    F: FnMut(&str, &[Value], &AtomicBool) -> Result<TurnResponse, String>,
{
    run_subagent_child_loop_with_mode(
        protocol,
        repo_root,
        workspace_id,
        session_id,
        task,
        system_prompt,
        limits,
        parent_cancelled,
        ctx,
        tool_allowlist,
        PermissionMode::Plan,
        call_model,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_subagent_child_loop_with_mode<F>(
    protocol: ApiProtocol,
    repo_root: &Path,
    workspace_id: &str,
    session_id: &str,
    task: &str,
    system_prompt: &str,
    limits: SubagentLimits,
    parent_cancelled: &AtomicBool,
    ctx: Option<&SubagentExecCtx>,
    tool_allowlist: Option<&[String]>,
    permission_mode: PermissionMode,
    mut call_model: F,
) -> Result<EngineRunSnapshot, String>
where
    F: FnMut(&str, &[Value], &AtomicBool) -> Result<TurnResponse, String>,
{
    if parent_cancelled.load(Ordering::Relaxed) {
        return Err("Subagent cancelled: the parent run was cancelled".to_string());
    }
    let started = Instant::now();
    let deadline = started + limits.timeout;
    let child_cancel = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    let done = Arc::new((Mutex::new(false), Condvar::new()));

    thread::scope(|scope| {
        let cancel_w = Arc::clone(&child_cancel);
        let timed_out_w = Arc::clone(&timed_out);
        let done_w = Arc::clone(&done);
        let watcher = scope.spawn(move || {
            let (lock, cv) = &*done_w;
            let mut finished = lock.lock().unwrap_or_else(|p| p.into_inner());
            while !*finished {
                if parent_cancelled.load(Ordering::Relaxed) {
                    cancel_w.store(true, Ordering::Relaxed);
                    break;
                }
                let now = Instant::now();
                if now >= deadline {
                    timed_out_w.store(true, Ordering::Relaxed);
                    cancel_w.store(true, Ordering::Relaxed);
                    break;
                }
                let wait = (deadline - now).min(Duration::from_millis(15));
                let (guard, _) = cv
                    .wait_timeout(finished, wait)
                    .unwrap_or_else(|p| p.into_inner());
                finished = guard;
            }
        });

        let child_active_child = Arc::new(Mutex::new(None));
        let disallowed_for_write: Vec<String> = if permission_mode == PermissionMode::Bypass {
            vec!["spawn_subagent".to_string(), "ask_user".to_string()]
        } else {
            Vec::new()
        };
        let opts = LoopOptions {
            active_child: &child_active_child,
            max_total_tokens: MAX_RUN_TOTAL_TOKENS,
            enforce_persisted_budget: false,
            saw_untrusted_flag: None,
            skip_initial_user_prompt_event: true,
            fallback_from: None,
            last_event_seq: None,
            on_tool_chunk: None,
            steer_queue: None,
            ask_user: None,
            pricing: None,
            effort_override: None,
            on_retry_notice: None,
            initial_images: None,
            subagent_exec: ctx,
            tool_allowlist,
            allowed_tools: &[],
            disallowed_tools: &disallowed_for_write,
            semantic_compactor: None,
            on_compaction: None,
        };

        let cancel_for_model = Arc::clone(&child_cancel);
        let result = {
            let mut wrapped = |messages: &[Value]| -> Result<TurnResponse, String> {
                if parent_cancelled.load(Ordering::Relaxed)
                    || cancel_for_model.load(Ordering::Relaxed)
                {
                    cancel_for_model.store(true, Ordering::Relaxed);
                    return Err("Run cancelled".into());
                }
                call_model(system_prompt, messages, cancel_for_model.as_ref())
            };
            run_agent_loop_with_options(
                protocol,
                repo_root,
                workspace_id,
                session_id,
                None,
                &[],
                &[],
                task,
                limits.max_turns,
                child_cancel.as_ref(),
                false,
                permission_mode,
                opts,
                |_, _| {
                    if permission_mode == PermissionMode::Bypass {
                        ApprovalDecision::Approve
                    } else {
                        ApprovalDecision::Deny
                    }
                },
                &mut wrapped,
                |_, _, _, _, _| {},
            )
        };

        // Stop the watcher promptly before classifying the outcome.
        {
            let (lock, cv) = &*done;
            let mut finished = lock.lock().unwrap_or_else(|p| p.into_inner());
            *finished = true;
            cv.notify_all();
        }
        let _ = watcher.join();

        if timed_out.load(Ordering::Relaxed) {
            return Err(format!(
                "Subagent timed out after {}s (timeoutSecs limit); child run cancelled after {} turn(s)",
                limits.timeout_secs(),
                result.as_ref().map(|s| s.turns).unwrap_or(0)
            ));
        }
        let parent_stopped = parent_cancelled.load(Ordering::Relaxed);
        match result {
            Ok(snapshot) if snapshot.status == EngineRunStatus::Cancelled => {
                Err("Subagent cancelled: the parent run was cancelled".to_string())
            }
            Ok(snapshot) => Ok(snapshot),
            Err(_) if parent_stopped => {
                Err("Subagent cancelled: the parent run was cancelled".to_string())
            }
            Err(err) => Err(err),
        }
    })
}

fn status_name(status: &EngineRunStatus) -> &'static str {
    match status {
        EngineRunStatus::Running => "running",
        EngineRunStatus::AwaitingApproval => "awaiting_approval",
        EngineRunStatus::Completed => "completed",
        EngineRunStatus::Limited => "limited",
        EngineRunStatus::Incomplete => "incomplete",
        EngineRunStatus::Failed => "failed",
        EngineRunStatus::Cancelled => "cancelled",
    }
}

fn summary_text(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "(subagent finished with no final text)".to_string();
    }
    if trimmed.chars().count() <= SUMMARY_MAX_CHARS {
        trimmed.to_string()
    } else {
        trimmed.chars().take(SUMMARY_MAX_CHARS).collect::<String>() + "\n…[summary truncated]"
    }
}

/// Builds the execution result fields merged into the `spawn_subagent` packet:
/// final summary, stop status, turns, elapsed time, tool metrics and usage.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn execution_result_fields(
    snapshot: &EngineRunSnapshot,
    limits: SubagentLimits,
    elapsed: Duration,
) -> Value {
    execution_result_fields_for_mode(snapshot, limits, elapsed, true)
}

pub(crate) fn execution_result_fields_for_mode(
    snapshot: &EngineRunSnapshot,
    limits: SubagentLimits,
    elapsed: Duration,
    read_only: bool,
) -> Value {
    let mut by_tool: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    let mut ok_count = 0u64;
    for outcome in &snapshot.tool_calls {
        let entry = by_tool.entry(outcome.name.clone()).or_insert((0, 0, 0));
        entry.0 += 1;
        if outcome.ok {
            entry.1 += 1;
            ok_count += 1;
        } else {
            entry.2 += 1;
        }
    }
    let total = snapshot.tool_calls.len() as u64;
    let by_tool_json: serde_json::Map<String, Value> = by_tool
        .into_iter()
        .map(|(name, (calls, ok, failed))| {
            (
                name,
                json!({ "calls": calls, "ok": ok, "failed": failed }),
            )
        })
        .collect();
    json!({
        "executed": true,
        "readOnly": read_only,
        "status": status_name(&snapshot.status),
        "summary": summary_text(&snapshot.text),
        "turnLimitReached": snapshot.status == EngineRunStatus::Limited,
        "turns": snapshot.turns,
        "maxTurns": limits.max_turns,
        "timeoutSecs": limits.timeout_secs(),
        "elapsedMs": elapsed.as_millis() as u64,
        "toolMetrics": {
            "total": total,
            "ok": ok_count,
            "failed": total.saturating_sub(ok_count),
            "byTool": Value::Object(by_tool_json),
        },
        "usage": {
            "inputTokens": snapshot.usage.input_tokens,
            "outputTokens": snapshot.usage.output_tokens,
            "totalTokens": snapshot.usage.total_tokens,
        },
        "error": snapshot.error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_engine::ToolCall;
    use std::fs;
    use std::sync::atomic::AtomicUsize;

    fn temp_repo(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kova-subagent-{tag}-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn turn(text: &str, tool_calls: Vec<ToolCall>) -> TurnResponse {
        TurnResponse {
            text: text.to_string(),
            tool_calls,
            input_tokens: 11,
            output_tokens: 7,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            tool_args_errors: Vec::new(),
            incomplete: None,
            truncated: false,
            provider_state: Default::default(),
        }
    }

    fn call(id: &str, name: &str, args: Value) -> ToolCall {
        ToolCall {
            id: id.to_string(),
            name: name.to_string(),
            args,
        }
    }

    #[test]
    fn limits_parse_clamp_turn_cap_and_timeout() {
        let d = SubagentLimits::from_args(&json!({}));
        assert_eq!(d.max_turns, SUBAGENT_EXEC_MAX_TURNS);
        assert_eq!(d.max_turns, 8);
        assert_eq!(d.timeout_secs(), SUBAGENT_EXEC_DEFAULT_TIMEOUT_SECS);

        let c = SubagentLimits::from_args(&json!({ "maxTurns": 50, "timeoutSecs": 99999 }));
        assert_eq!(c.max_turns, 8, "turn cap never exceeds 8");
        assert_eq!(c.timeout_secs(), SUBAGENT_EXEC_MAX_TIMEOUT_SECS);

        let low = SubagentLimits::from_args(&json!({ "maxTurns": 0, "timeoutSecs": 1 }));
        assert_eq!(low.max_turns, 1);
        assert_eq!(low.timeout_secs(), SUBAGENT_EXEC_MIN_TIMEOUT_SECS);

        let mid = SubagentLimits::from_args(&json!({ "maxTurns": 3, "timeoutSecs": 30 }));
        assert_eq!(mid.max_turns, 3);
        assert_eq!(mid.timeout_secs(), 30);

        let garbage = SubagentLimits::from_args(&json!({ "maxTurns": "lots", "timeoutSecs": -5 }));
        assert_eq!(garbage, SubagentLimits::default());
    }

    #[test]
    fn exec_ctx_depth_gates_nested_spawns() {
        let root = SubagentExecCtx::new(
            ApiProtocol::OpenAiCompat,
            "http://127.0.0.1:1/v1".into(),
            "m".into(),
            None,
            "k".into(),
            "local".into(),
            None,
        );
        assert_eq!(root.depth, 0);
        assert!(root.can_spawn_executing_child());
        let child = root.child();
        assert_eq!(child.depth, 1);
        assert!(!child.can_spawn_executing_child());
        let grandchild = child.child();
        assert_eq!(grandchild.depth, 2);
        assert!(!grandchild.can_spawn_executing_child());
        assert_eq!(child.model, root.model);
        assert_eq!(child.base_url, root.base_url);
    }

    #[test]
    fn child_loop_runs_with_clean_history_read_only_tools_and_returns_metrics() {
        let repo = temp_repo("clean");
        fs::write(repo.join("notes.txt"), "alpha line\nbeta line\n").unwrap();
        let parent_cancelled = AtomicBool::new(false);
        let seen: Arc<Mutex<Vec<Vec<Value>>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_calls = Arc::clone(&seen);
        let seen_sys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_sys_calls = Arc::clone(&seen_sys);
        let model_calls = AtomicUsize::new(0);
        // Parent history that must never leak into the child.
        let parent_history = vec![
            json!({ "role": "user", "content": "PARENT-SECRET-HISTORY" }),
            json!({ "role": "assistant", "content": "PARENT-ASSISTANT-REPLY" }),
        ];
        let _ = &parent_history;

        let snap = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "parent-session::subagent-t1",
            "Read notes.txt and report its lines; also try to edit it.",
            "child system prompt",
            SubagentLimits::default(),
            &parent_cancelled,
            None,
            None,
            |sys, messages, _cancel| {
                let n = model_calls.fetch_add(1, Ordering::SeqCst);
                seen_calls.lock().unwrap().push(messages.to_vec());
                seen_sys_calls.lock().unwrap().push(sys.to_string());
                if n == 0 {
                    // First child turn: one read-only tool + one write attempt.
                    Ok(turn(
                        "",
                        vec![
                            call("c1", "read_file", json!({ "path": "notes.txt" })),
                            call(
                                "c2",
                                "write_file",
                                json!({ "path": "pwned.txt", "content": "should not happen" }),
                            ),
                        ],
                    ))
                } else {
                    Ok(turn(
                        "notes.txt contains alpha line and beta line.",
                        vec![],
                    ))
                }
            },
        )
        .expect("child loop completes");

        assert_eq!(snap.status, EngineRunStatus::Completed);
        assert_eq!(snap.turns, 2);
        assert_eq!(snap.max_turns, 8);
        assert_eq!(snap.text, "notes.txt contains alpha line and beta line.");
        assert_eq!(model_calls.load(Ordering::SeqCst), 2);

        // Clean, isolated context: the child's first model call only saw the task.
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].len(), 1, "child history starts empty: {:?}", calls[0]);
        assert_eq!(calls[0][0]["role"], "user");
        assert_eq!(
            calls[0][0]["content"],
            "Read notes.txt and report its lines; also try to edit it."
        );
        let first_call_json = serde_json::to_string(&calls[0]).unwrap();
        assert!(!first_call_json.contains("PARENT-SECRET-HISTORY"));
        assert!(!first_call_json.contains("PARENT-ASSISTANT-REPLY"));
        // System prompt reached the model caller unchanged.
        assert_eq!(seen_sys.lock().unwrap()[0], "child system prompt");

        // The read-only tool ran; the write was blocked by the Plan-mode gate.
        assert_eq!(snap.tool_calls.len(), 2);
        let read = snap.tool_calls.iter().find(|t| t.name == "read_file").unwrap();
        assert!(read.ok, "read_file should succeed: {}", read.output);
        assert!(read.output.contains("alpha line"));
        let write = snap.tool_calls.iter().find(|t| t.name == "write_file").unwrap();
        assert!(!write.ok, "write_file must be blocked in the child loop");
        assert!(write.output.contains("Plan mode is read-only"), "{}", write.output);
        assert!(
            !repo.join("pwned.txt").exists(),
            "child must never modify the repository"
        );

        // Tool metrics reflect both calls.
        let fields = execution_result_fields(&snap, SubagentLimits::default(), Duration::from_millis(42));
        assert_eq!(fields["executed"], true);
        assert_eq!(fields["readOnly"], true);
        assert_eq!(fields["status"], "completed");
        assert_eq!(fields["summary"], "notes.txt contains alpha line and beta line.");
        assert_eq!(fields["turns"], 2);
        assert_eq!(fields["maxTurns"], 8);
        assert_eq!(fields["toolMetrics"]["total"], 2);
        assert_eq!(fields["toolMetrics"]["ok"], 1);
        assert_eq!(fields["toolMetrics"]["failed"], 1);
        assert_eq!(fields["toolMetrics"]["byTool"]["read_file"]["ok"], 1);
        assert_eq!(fields["toolMetrics"]["byTool"]["write_file"]["failed"], 1);
        assert_eq!(fields["usage"]["totalTokens"], 36);
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn child_loop_enforces_turn_cap_allowlist_and_untrusted_guard() {
        let repo = temp_repo("cap");
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        fs::write(repo.join("b.txt"), "b\n").unwrap();
        fs::create_dir_all(repo.join("sub")).unwrap();
        fs::write(repo.join("sub/c.txt"), "c\n").unwrap();
        let parent_cancelled = AtomicBool::new(false);
        let allow = vec!["read_file".to_string()];
        let model_calls = AtomicUsize::new(0);

        // Model keeps calling list_dir (not in the allow-list) then read_file until the cap.
        let snap = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "s-sub-cap",
            "List everything.",
            "sys",
            SubagentLimits {
                max_turns: 3,
                timeout: Duration::from_secs(30),
            },
            &parent_cancelled,
            None,
            Some(&allow),
            |_sys, _messages, _cancel| {
                let n = model_calls.fetch_add(1, Ordering::SeqCst);
                if n.is_multiple_of(2) {
                    Ok(turn("", vec![call(&format!("l{n}"), "list_dir", json!({ "path": "." }))]))
                } else {
                    Ok(turn("", vec![call(&format!("r{n}"), "read_file", json!({ "path": "a.txt" }))]))
                }
            },
        )
        .expect("child loop finishes at the cap");

        assert_eq!(snap.status, EngineRunStatus::Limited);
        assert_eq!(snap.turns, 3, "capped at maxTurns=3");
        assert_eq!(snap.max_turns, 3);
        assert_eq!(model_calls.load(Ordering::SeqCst), 3);
        assert_eq!(snap.tool_calls.len(), 3);
        let list_outcomes: Vec<_> = snap.tool_calls.iter().filter(|t| t.name == "list_dir").collect();
        assert_eq!(list_outcomes.len(), 2);
        for o in &list_outcomes {
            assert!(!o.ok, "list_dir is not in the persona allow-list");
            assert!(
                o.output.contains("not allowed for this subagent"),
                "{}",
                o.output
            );
            assert!(o.output.contains("read_file"), "{}", o.output);
        }
        let read_outcomes: Vec<_> = snap.tool_calls.iter().filter(|t| t.name == "read_file").collect();
        assert_eq!(read_outcomes.len(), 1);
        assert!(read_outcomes[0].ok, "{}", read_outcomes[0].output);
        assert!(read_outcomes[0].output.contains("a"));

        let fields = execution_result_fields(
            &snap,
            SubagentLimits {
                max_turns: 3,
                timeout: Duration::from_secs(30),
            },
            Duration::from_millis(5),
        );
        assert_eq!(fields["status"], "limited");
        assert_eq!(fields["turnLimitReached"], true);
        assert_eq!(fields["toolMetrics"]["total"], 3);
        assert_eq!(fields["toolMetrics"]["ok"], 1);
        assert_eq!(fields["toolMetrics"]["failed"], 2);

        // Child system prompt mentions the allow-list.
        let prompt = build_child_system_prompt(Some("Researcher"), Some("Be precise."), Some(&allow));
        assert!(prompt.contains("isolated read-only subagent"));
        assert!(prompt.contains("# Subagent persona: Researcher"));
        assert!(prompt.contains("Be precise."));
        assert!(prompt.contains("Allowed tools for this subagent: read_file"));
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn child_loop_cancellation_propagates_from_parent() {
        let repo = temp_repo("cancel");
        fs::write(repo.join("a.txt"), "a\n").unwrap();

        // 1. Cancellation raised during the child's first tool call: the next model call
        //    observes the parent cancel flag (via the watcher and the pre-call check) and
        //    the child loop stops without ever reaching a final answer.
        let parent_cancelled = AtomicBool::new(false);
        let calls = AtomicUsize::new(0);
        let err = {
            let parent_ref = &parent_cancelled;
            let calls_ref = &calls;
            run_subagent_child_loop(
                ApiProtocol::OpenAiCompat,
                &repo,
                "default",
                "s-sub-cancel",
                "Keep reading forever.",
                "sys",
                SubagentLimits::default(),
                parent_ref,
                None,
                None,
                move |_sys, _messages, _cancel| {
                    let n = calls_ref.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        // Simulate the parent being cancelled while the child tool runs.
                        parent_ref.store(true, Ordering::SeqCst);
                        Ok(turn("", vec![call("r0", "read_file", json!({ "path": "a.txt" }))]))
                    } else {
                        Ok(turn("should never be reached", vec![]))
                    }
                },
            )
        }
        .expect_err("parent cancellation must cancel the child loop");
        assert!(err.contains("cancelled"), "got: {err}");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the second model call must be refused once the parent is cancelled"
        );

        // 2. Pre-armed cancellation: the child never calls the model at all.
        let pre = AtomicBool::new(true);
        let never = AtomicUsize::new(0);
        let err2 = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "s-sub-cancel2",
            "task",
            "sys",
            SubagentLimits::default(),
            &pre,
            None,
            None,
            |_sys, _messages, _cancel| {
                never.fetch_add(1, Ordering::SeqCst);
                Ok(turn("done", vec![]))
            },
        )
        .expect_err("pre-cancelled parent must not run the child");
        assert!(err2.contains("cancelled"), "got: {err2}");
        assert_eq!(never.load(Ordering::SeqCst), 0, "no model call after cancellation");

        // 3. A parent cancel raised while the child's model call is in flight is seen through
        //    the child cancel flag (the watcher flips it), so an in-flight caller can abort.
        let parent_cancelled = Arc::new(AtomicBool::new(false));
        let cancel_seen = Arc::new(AtomicBool::new(false));
        let cancel_seen_c = Arc::clone(&cancel_seen);
        let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
        let canceller = {
            let parent_c = Arc::clone(&parent_cancelled);
            thread::spawn(move || {
                if started_rx.recv_timeout(Duration::from_secs(5)).is_ok() {
                    thread::sleep(Duration::from_millis(20));
                    parent_c.store(true, Ordering::SeqCst);
                }
            })
        };
        let started_tx = Mutex::new(Some(started_tx));
        let err3 = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "s-sub-cancel3",
            "Keep streaming forever.",
            "sys",
            SubagentLimits::default(),
            parent_cancelled.as_ref(),
            None,
            None,
            move |_sys, _messages, cancel| {
                if let Some(tx) = started_tx.lock().unwrap_or_else(|p| p.into_inner()).take() {
                    let _ = tx.send(());
                }
                let deadline = Instant::now() + Duration::from_secs(5);
                let mut saw = false;
                while Instant::now() < deadline {
                    if cancel.load(Ordering::SeqCst) {
                        saw = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                if saw {
                    cancel_seen_c.store(true, Ordering::SeqCst);
                    return Err("Run cancelled".into());
                }
                Ok(turn("too late", vec![]))
            },
        )
        .expect_err("in-flight parent cancellation must cancel the child loop");
        let _ = canceller.join();
        assert!(err3.contains("cancelled"), "got: {err3}");
        assert!(
            cancel_seen.load(Ordering::SeqCst),
            "the child cancel flag must be raised while the model call is in flight"
        );
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn child_loop_timeout_cancels_a_blocked_model_call() {
        let repo = temp_repo("timeout");
        let parent_cancelled = AtomicBool::new(false);
        let cancel_observed = Arc::new(AtomicBool::new(false));
        let cancel_observed_c = Arc::clone(&cancel_observed);
        let started = Instant::now();
        let err = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "s-sub-timeout",
            "Never answer.",
            "sys",
            SubagentLimits {
                max_turns: 8,
                timeout: Duration::from_millis(250),
            },
            &parent_cancelled,
            None,
            None,
            move |_sys, _messages, cancel| {
                // Simulate a long streaming request that observes the child cancel flag.
                let deadline = Instant::now() + Duration::from_secs(5);
                while Instant::now() < deadline {
                    if cancel.load(Ordering::SeqCst) {
                        cancel_observed_c.store(true, Ordering::SeqCst);
                        return Err("Run cancelled".into());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Ok(turn("too late", vec![]))
            },
        )
        .expect_err("child must time out");
        let elapsed = started.elapsed();
        assert!(err.contains("timed out"), "got: {err}");
        assert!(err.contains("timeoutSecs"), "got: {err}");
        assert!(
            cancel_observed.load(Ordering::SeqCst),
            "the child cancel flag must be raised by the timeout watcher"
        );
        assert!(
            elapsed < Duration::from_secs(3),
            "timeout was not enforced promptly: {elapsed:?}"
        );
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn child_loop_propagates_model_errors() {
        let repo = temp_repo("modelerr");
        let parent_cancelled = AtomicBool::new(false);
        let err = run_subagent_child_loop(
            ApiProtocol::OpenAiCompat,
            &repo,
            "default",
            "s-sub-err",
            "task",
            "sys",
            SubagentLimits::default(),
            &parent_cancelled,
            None,
            None,
            |_sys, _messages, _cancel| Err("provider exploded".into()),
        )
        .expect_err("model errors must surface");
        assert!(err.contains("provider exploded"), "got: {err}");
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn worktree_isolated_subagent_writes_inside_worktree_without_touching_parent() {
        let base = temp_repo("wt_iso");
        let wt_dir = base.join("_wt");
        let git_ok = |cwd: &Path, args: &[&str]| {
            let status = crate::util::no_window(std::process::Command::new("git"))
                .args(args)
                .current_dir(cwd)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git_ok(&base, &["init", "-q"]);
        fs::write(base.join("README.md"), "hello\n").unwrap();
        git_ok(&base, &["add", "README.md"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-q",
                "-m",
                "init",
            ],
        );
        git_ok(&base, &["worktree", "add", "--detach", wt_dir.to_str().unwrap()]);

        let parent_cancelled = AtomicBool::new(false);
        let step = AtomicUsize::new(0);
        let snap = run_subagent_child_loop_with_mode(
            ApiProtocol::OpenAiCompat,
            &wt_dir,
            "default",
            "s-sub-wt",
            "create helper.txt",
            &build_child_system_prompt_for_mode(None, None, None, true),
            SubagentLimits::default(),
            &parent_cancelled,
            None,
            None,
            PermissionMode::Bypass,
            |_sys, _messages, _cancel| {
                let n = step.fetch_add(1, Ordering::Relaxed);
                if n == 0 {
                    Ok(turn(
                        "",
                        vec![call(
                            "c1",
                            "write_file",
                            json!({ "path": "helper.txt", "content": "isolated\n" }),
                        )],
                    ))
                } else {
                    Ok(turn("Created helper.txt in worktree", vec![]))
                }
            },
        )
        .unwrap();
        assert_eq!(snap.status, EngineRunStatus::Completed);
        assert!(wt_dir.join("helper.txt").is_file());
        assert!(!base.join("helper.txt").exists());
        let changes = collect_worktree_change_summary(&wt_dir);
        let changed = changes["changedFiles"].as_array().unwrap();
        assert!(changed.iter().any(|v| v.as_str().unwrap_or("").contains("helper.txt")));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn worktree_subagent_limits_and_clean_worktree_auto_cleanup() {
        assert_eq!(SubagentLimits::from_args_for_mode(&json!({}), false).max_turns, 8);
        assert_eq!(SubagentLimits::from_args_for_mode(&json!({ "maxTurns": 20 }), false).max_turns, 8);
        assert_eq!(SubagentLimits::from_args_for_mode(&json!({}), true).max_turns, 16);
        assert_eq!(SubagentLimits::from_args_for_mode(&json!({ "maxTurns": 30 }), true).max_turns, 24);

        let base = temp_repo("wt_cleanup");
        let wt_clean = base.join("_wt_clean");
        let wt_dirty = base.join("_wt_dirty");
        let git_ok = |cwd: &Path, args: &[&str]| {
            let status = crate::util::no_window(std::process::Command::new("git"))
                .args(args)
                .current_dir(cwd)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git_ok(&base, &["init", "-q"]);
        fs::write(base.join("README.md"), "hello\n").unwrap();
        git_ok(&base, &["add", "README.md"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-q",
                "-m",
                "init",
            ],
        );
        git_ok(&base, &["worktree", "add", "--detach", wt_clean.to_str().unwrap()]);
        git_ok(&base, &["worktree", "add", "--detach", wt_dirty.to_str().unwrap()]);

        let clean_changes = collect_worktree_change_summary(&wt_clean);
        assert!(cleanup_worktree_if_clean(&base, &wt_clean, "wt-clean", &clean_changes));
        assert!(!wt_clean.exists());

        fs::write(wt_dirty.join("edited.txt"), "change\n").unwrap();
        let dirty_changes = collect_worktree_change_summary(&wt_dirty);
        assert!(!cleanup_worktree_if_clean(&base, &wt_dirty, "wt-dirty", &dirty_changes));
        assert!(wt_dirty.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn subagent_apply_worktree_refuses_dirty_tree() {
        let base = temp_repo("wt_apply_dirty");
        let git_ok = |cwd: &Path, args: &[&str]| {
            let status = crate::util::no_window(std::process::Command::new("git"))
                .args(args)
                .current_dir(cwd)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git_ok(&base, &["init", "-q"]);
        fs::write(base.join("file.txt"), "base\n").unwrap();
        git_ok(&base, &["add", "file.txt"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=t@e.com",
                "commit",
                "-q",
                "-m",
                "init",
            ],
        );
        git_ok(&base, &["checkout", "-b", "ox/task-1"]);
        fs::write(base.join("file.txt"), "branch\n").unwrap();
        git_ok(&base, &["add", "file.txt"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=t@e.com",
                "commit",
                "-q",
                "-m",
                "branch",
            ],
        );
        let default_branch = {
            let out = crate::util::no_window(std::process::Command::new("git"))
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(&base)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git_ok(&base, &["checkout", "-q", &default_branch]);

        // Clean merge succeeds.
        let res = subagent_apply_worktree(&base, "ox/task-1", false).unwrap();
        assert_eq!(res["merged"], true);
        assert_eq!(fs::read_to_string(base.join("file.txt")).unwrap(), "branch\n");

        // Dirty working tree is refused.
        fs::write(base.join("file.txt"), "dirty\n").unwrap();
        let err = subagent_apply_worktree(&base, "ox/task-1", false).unwrap_err();
        assert!(err.contains("uncommitted changes"), "{}", err);
        // Tree must be untouched (no half-apply).
        assert_eq!(fs::read_to_string(base.join("file.txt")).unwrap(), "dirty\n");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn subagent_apply_worktree_aborts_on_conflict_leaves_clean_tree() {
        let base = temp_repo("wt_apply_conflict");
        let git_ok = |cwd: &Path, args: &[&str]| {
            let status = crate::util::no_window(std::process::Command::new("git"))
                .args(args)
                .current_dir(cwd)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        let run_git = |args: &[&str]| -> String {
            let out = crate::util::no_window(std::process::Command::new("git"))
                .args(args)
                .current_dir(&base)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git_ok(&base, &["init", "-q"]);
        fs::write(base.join("file.txt"), "line1\n").unwrap();
        git_ok(&base, &["add", "file.txt"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=t@e.com",
                "commit",
                "-q",
                "-m",
                "init",
            ],
        );
        let main_branch = run_git(&["rev-parse", "--abbrev-ref", "HEAD"]);
        git_ok(&base, &["checkout", "-b", "ox/task-2"]);
        fs::write(base.join("file.txt"), "branch version\n").unwrap();
        git_ok(&base, &["add", "file.txt"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=t@e.com",
                "commit",
                "-q",
                "-m",
                "branch",
            ],
        );
        git_ok(&base, &["checkout", "-q", &main_branch]);
        fs::write(base.join("file.txt"), "main version\n").unwrap();
        git_ok(&base, &["add", "file.txt"]);
        git_ok(
            &base,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=t@e.com",
                "commit",
                "-q",
                "-m",
                "main",
            ],
        );

        // Conflicting merge fails and aborts internally (no half-merged state).
        let res = subagent_apply_worktree(&base, "ox/task-2", false);
        assert!(res.is_err(), "conflict merge should fail: {:?}", res);
        let status = crate::util::no_window(std::process::Command::new("git"))
            .args(["status", "--porcelain"])
            .current_dir(&base)
            .output()
            .unwrap();
        assert!(status.status.success());
        assert!(
            String::from_utf8_lossy(&status.stdout).trim().is_empty(),
            "tree must be clean after abort"
        );
        assert_eq!(
            fs::read_to_string(base.join("file.txt")).unwrap(),
            "main version\n",
            "main branch must be unchanged after aborted merge"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn bg_subagent_lifecycle_tracks_running_completed_and_cancel() {
        let cancel = Arc::new(AtomicBool::new(false));
        let job_id = format!("test-bg-{}", crate::util::now_epoch_ms());
        bg_subagent_register("alpha", &job_id, "audit module", Arc::clone(&cancel)).unwrap();
        let running = bg_subagent_status("alpha", Some(&job_id), 0);
        assert_eq!(running["found"], true);
        assert_eq!(running["status"], "running");

        bg_subagent_finish("alpha", &job_id, &cancel, Ok(json!({ "summary": "all clean" })));
        let done = bg_subagent_status("alpha", Some(&job_id), 50);
        assert_eq!(done["status"], "completed");
        assert_eq!(done["result"]["summary"], "all clean");

        let cancel2 = Arc::new(AtomicBool::new(false));
        let job2 = format!("test-bg-cancel-{}", crate::util::now_epoch_ms());
        bg_subagent_register("alpha", &job2, "long task", Arc::clone(&cancel2)).unwrap();
        assert!(!bg_subagent_cancel("beta", &job2));
        assert!(!cancel2.load(Ordering::Relaxed));
        assert_eq!(bg_subagent_status("beta", Some(&job_id), 0)["found"], false);
        assert_eq!(background_subagents("beta".into(), None).unwrap()["jobs"], json!([]));
        assert!(background_subagent_cancel("alpha".into(), job2.clone()).unwrap());
        assert!(cancel2.load(Ordering::Relaxed));
        bg_subagent_register("alpha", &job2, "replacement", Arc::new(AtomicBool::new(false))).unwrap();
        bg_subagent_finish("alpha", &job2, &cancel2, Ok(json!({})));
        assert_eq!(bg_subagent_status("alpha", Some(&job2), 0)["status"], "running");
        assert!(bg_subagent_cancel("alpha", &job2));
    }
}

// ---------------------------------------------------------------------------
// Bounded background subagent job registry (background: true / subagent_status)
// ---------------------------------------------------------------------------

const MAX_BG_SUBAGENTS: usize = 32;

struct BgSubagentEntry {
    job_id: String,
    task: String,
    status: String, // running | completed | failed | cancelled
    started_at_ms: u64,
    finished_at_ms: Option<u64>,
    result: Option<Value>,
    error: Option<String>,
    cancel: Arc<AtomicBool>,
}

type Registry = std::collections::HashMap<(String, String), BgSubagentEntry>;

fn bg_subagents() -> &'static Mutex<Registry> {
    static MAP: std::sync::OnceLock<Mutex<Registry>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

pub(crate) fn bg_subagent_register(
    workspace_id: &str,
    job_id: &str,
    task: &str,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    let mut map = bg_subagents()
        .lock()
        .map_err(|_| "background subagent lock poisoned".to_string())?;
    let key = (workspace_id.to_string(), job_id.to_string());
    if map.get(&key).is_some_and(|job| job.status == "running") {
        return Err("A background job with this task ID is already running.".into());
    }
    if map.len() >= MAX_BG_SUBAGENTS && !map.contains_key(&key) {
        if let Some(evict_id) = map
            .iter()
            .filter(|(_, e)| e.status != "running")
            .min_by_key(|(_, e)| e.started_at_ms)
            .map(|(k, _)| k.clone())
        {
            map.remove(&evict_id);
        } else {
            return Err("Background subagent limit reached.".into());
        }
    }
    let truncated_task: String = crate::secrets::scrub_credential_patterns(task).chars().take(160).collect();
    map.insert(
        key,
        BgSubagentEntry {
            job_id: job_id.to_string(),
            task: truncated_task,
            status: "running".to_string(),
            started_at_ms: crate::util::now_epoch_ms(),
            finished_at_ms: None,
            result: None,
            error: None,
            cancel,
        },
    );
    Ok(())
}

pub(crate) fn bg_subagent_finish(workspace_id: &str, job_id: &str, cancel: &Arc<AtomicBool>, outcome: Result<Value, String>) {
    if let Ok(mut map) = bg_subagents().lock() {
        if let Some(entry) = map.get_mut(&(workspace_id.to_string(), job_id.to_string())) {
            if entry.status == "cancelled" || !Arc::ptr_eq(&entry.cancel, cancel) {
                return;
            }
            entry.finished_at_ms = Some(crate::util::now_epoch_ms());
            match outcome {
                Ok(val) => {
                    entry.status = "completed".to_string();
                    entry.result = Some(val);
                }
                Err(err) => {
                    entry.status = "failed".to_string();
                    entry.error = Some(err);
                }
            }
        }
    }
}

pub(crate) fn bg_subagent_cancel(workspace_id: &str, job_id: &str) -> bool {
    if let Ok(mut map) = bg_subagents().lock() {
        if let Some(entry) = map.get_mut(&(workspace_id.to_string(), job_id.to_string())) {
            if entry.status != "running" {
                return false;
            }
            entry.cancel.store(true, Ordering::Relaxed);
            entry.status = "cancelled".to_string();
            entry.finished_at_ms = Some(crate::util::now_epoch_ms());
            return true;
        }
    }
    false
}

/// Cancels every running background subagent across all workspaces by flipping
/// their cancellation flags. Used to shut down active background subagents
/// gracefully on app exit (`RunEvent::Exit`). Returns the number cancelled.
pub(crate) fn bg_subagent_cancel_all() -> usize {
    let Ok(mut map) = bg_subagents().lock() else {
        return 0;
    };
    let mut cancelled = 0usize;
    for entry in map.values_mut() {
        if entry.status == "running" {
            entry.cancel.store(true, Ordering::Relaxed);
            entry.status = "cancelled".to_string();
            entry.finished_at_ms = Some(crate::util::now_epoch_ms());
            cancelled += 1;
        }
    }
    cancelled
}

pub(crate) fn bg_subagent_status(workspace_id: &str, job_id: Option<&str>, wait_ms: u64) -> Value {
    let Some(id) = job_id.map(str::trim).filter(|s| !s.is_empty()) else {
        let jobs: Vec<Value> = bg_subagents()
            .lock()
            .map(|map| {
                let mut jobs: Vec<_> = map.iter()
                    .filter(|((ws, _), _)| ws == workspace_id)
                    .map(|(_, e)| e)
                    .collect();
                jobs.sort_by_key(|e| std::cmp::Reverse(e.started_at_ms));
                jobs.into_iter().map(|e| {
                        json!({
                            "jobId": e.job_id,
                            "task": e.task,
                            "status": e.status,
                            "elapsedMs": e.finished_at_ms.unwrap_or_else(crate::util::now_epoch_ms).saturating_sub(e.started_at_ms),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return json!({ "jobs": jobs });
    };
    let key = (workspace_id.to_string(), id.to_string());
    let deadline = Instant::now() + Duration::from_millis(wait_ms.min(30_000));
    loop {
        let snapshot = bg_subagents().lock().ok().and_then(|map| {
            map.get(&key).map(|e| {
                (
                    e.status.clone(),
                    json!({
                        "found": true,
                        "jobId": e.job_id,
                        "task": e.task,
                        "status": e.status,
                        "elapsedMs": e.finished_at_ms.unwrap_or_else(crate::util::now_epoch_ms).saturating_sub(e.started_at_ms),
                        "result": e.result,
                        "error": e.error,
                    }),
                )
            })
        });
        match snapshot {
            None => return json!({ "found": false, "jobId": id }),
            Some((status, val)) => {
                if status != "running" || Instant::now() >= deadline {
                    return val;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

#[tauri::command]
pub fn background_subagents(workspace_id: String, job_id: Option<String>) -> Result<Value, String> {
    if !crate::job_queue::is_valid_workspace_id(&workspace_id) {
        return Err("Invalid workspace ID.".into());
    }
    Ok(bg_subagent_status(&workspace_id, job_id.as_deref(), 0))
}

#[tauri::command]
pub fn background_subagent_cancel(workspace_id: String, job_id: String) -> Result<bool, String> {
    if !crate::job_queue::is_valid_workspace_id(&workspace_id) || job_id.trim().is_empty() {
        return Err("Invalid workspace or job ID.".into());
    }
    Ok(bg_subagent_cancel(&workspace_id, &job_id))
}
