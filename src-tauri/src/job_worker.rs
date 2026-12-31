//! Background job worker (Issue #427).
//!
//! Claims queued jobs from `jobs.db` (enqueued by the routine scheduler, the
//! GitHub webhook bridge, or the Jobs screen) and executes them through the
//! real agent engine (`agent_engine::start_engine_run_inner`), then records
//! `completed` / `failed` (or re-queued) with event-stream notifications and
//! audit-log entries, and updates the owning mission in `schedules.json`.
//!
//! Execution bounds:
//! - only trusted repositories (`harness_trusted_repo_add`) are ever used;
//! - the provider/model comes from the job's router route (`routedModel`), then
//!   the worker config (`<hive>/job-worker.json`), then the router's own
//!   selection for the prompt;
//! - runs use the configured permission mode (default `bypass`, matching
//!   `PermissionMode::default()`), a bounded turn count and a hard run timeout;
//! - interactive approval/question prompts are never auto-answered: the run is
//!   cancelled and the job fails with an actionable error instead of hanging;
//! - concurrency is bounded to 1..=8 and shutdown is a stop flag + condvar wake,
//!   wired to `RunEvent::Exit` (which also cancels active engine runs).

use crate::agent_engine::{
    cancel_engine_run_inner, poll_engine_run_inner, start_engine_run_inner, AgentEngineState,
    EngineCapabilities, EngineRunSnapshot, EngineRunStatus, PermissionMode,
};
use crate::agent_store::AgentStoreState;
use crate::harness::{read_trusted_repos, HarnessLock};
use crate::job_queue::{
    claim_next_job_for, complete_job_for, fail_job_for, is_valid_workspace_id, queued_workspaces,
    JobQueueState, WorkerJob,
};
use crate::router::{
    default_router_config, load_router_config_internal, record_route_outcome_internal, select_route,
    RouteRequest, RouterConfig,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

pub(crate) const JOB_WORKER_AGENT_ID: &str = "job-worker";

const DEFAULT_CONCURRENCY: usize = 1;
const MIN_CONCURRENCY: usize = 1;
const MAX_CONCURRENCY: usize = 8;
const DEFAULT_POLL_INTERVAL_MS: u64 = 1_500;
const MIN_POLL_INTERVAL_MS: u64 = 100;
const MAX_POLL_INTERVAL_MS: u64 = 60_000;
const DEFAULT_MAX_TURNS: usize = 12;
const MIN_MAX_TURNS: usize = 1;
const MAX_MAX_TURNS: usize = 50;
const DEFAULT_RUN_TIMEOUT_MS: u64 = 600_000;
const MIN_RUN_TIMEOUT_MS: u64 = 5_000;
const MAX_RUN_TIMEOUT_MS: u64 = 2 * 60 * 60 * 1000;
const SHUTDOWN_GRACE_MS: u64 = 2_500;

/// Worker settings (`<hive>/job-worker.json`, optional). Missing fields use
/// defaults; `KOVA_JOB_WORKER` / `KOVA_JOB_WORKER_CONCURRENCY` override
/// `enabled` and `concurrency` (concurrency is read at startup).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct WorkerConfig {
    pub enabled: bool,
    pub concurrency: usize,
    pub poll_interval_ms: u64,
    pub max_turns: usize,
    pub run_timeout_ms: u64,
    pub permission_mode: PermissionMode,
    pub tool_access: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub secret_name: Option<String>,
    pub repo_cwd: Option<String>,
    /// Optional workspace allow-list; `None` means every workspace with queued jobs.
    pub workspaces: Option<Vec<String>>,
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            concurrency: DEFAULT_CONCURRENCY,
            poll_interval_ms: DEFAULT_POLL_INTERVAL_MS,
            max_turns: DEFAULT_MAX_TURNS,
            run_timeout_ms: DEFAULT_RUN_TIMEOUT_MS,
            permission_mode: PermissionMode::default(),
            tool_access: "full".to_string(),
            provider: None,
            model: None,
            secret_name: None,
            repo_cwd: None,
            workspaces: None,
        }
    }
}

fn nonempty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_permission_mode(raw: Option<&str>) -> PermissionMode {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("plan") => PermissionMode::Plan,
        Some("manual") => PermissionMode::Manual,
        Some("ask") => PermissionMode::Ask,
        Some("accept_edits") | Some("accept-edits") | Some("acceptedits") => {
            PermissionMode::AcceptEdits
        }
        _ => PermissionMode::default(),
    }
}

fn permission_mode_name(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Plan => "plan",
        PermissionMode::Manual => "manual",
        PermissionMode::Ask => "ask",
        PermissionMode::AcceptEdits => "accept_edits",
        PermissionMode::Bypass => "bypass",
    }
}

impl WorkerConfig {
    /// Pure parser used by `load()` and unit tests: optional JSON object plus
    /// raw env override strings (`KOVA_JOB_WORKER_CONCURRENCY`, `KOVA_JOB_WORKER`).
    pub(crate) fn from_json_and_env(
        file: Option<&Value>,
        env_concurrency: Option<&str>,
        env_enabled: Option<&str>,
    ) -> Self {
        let mut cfg = WorkerConfig::default();
        if let Some(obj) = file.and_then(Value::as_object) {
            if let Some(b) = obj.get("enabled").and_then(Value::as_bool) {
                cfg.enabled = b;
            }
            if let Some(n) = obj.get("concurrency").and_then(Value::as_u64) {
                cfg.concurrency = n as usize;
            }
            if let Some(n) = obj.get("pollIntervalMs").and_then(Value::as_u64) {
                cfg.poll_interval_ms = n;
            }
            if let Some(n) = obj.get("maxTurns").and_then(Value::as_u64) {
                cfg.max_turns = n as usize;
            }
            if let Some(n) = obj.get("runTimeoutSecs").and_then(Value::as_u64) {
                cfg.run_timeout_ms = n.saturating_mul(1000);
            }
            if let Some(s) = obj.get("permissionMode").and_then(Value::as_str) {
                cfg.permission_mode = parse_permission_mode(Some(s));
            }
            if let Some(t) = nonempty_str(obj.get("toolAccess")) {
                cfg.tool_access = t.to_ascii_lowercase();
            }
            cfg.provider = nonempty_str(obj.get("provider"));
            cfg.model = nonempty_str(obj.get("model"));
            cfg.secret_name = nonempty_str(obj.get("secretName"));
            cfg.repo_cwd = nonempty_str(obj.get("repoCwd"));
            if let Some(arr) = obj.get("workspaces").and_then(Value::as_array) {
                let list: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| is_valid_workspace_id(s))
                    .map(str::to_string)
                    .collect();
                cfg.workspaces = if list.is_empty() { None } else { Some(list) };
            }
        }
        if let Some(raw) = env_concurrency.and_then(|s| s.trim().parse::<usize>().ok()) {
            cfg.concurrency = raw;
        }
        if let Some(raw) = env_enabled {
            match raw.trim().to_ascii_lowercase().as_str() {
                "0" | "false" | "off" | "no" => cfg.enabled = false,
                "1" | "true" | "on" | "yes" => cfg.enabled = true,
                _ => {}
            }
        }
        cfg.concurrency = cfg.concurrency.clamp(MIN_CONCURRENCY, MAX_CONCURRENCY);
        cfg.poll_interval_ms = cfg
            .poll_interval_ms
            .clamp(MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS);
        cfg.max_turns = cfg.max_turns.clamp(MIN_MAX_TURNS, MAX_MAX_TURNS);
        cfg.run_timeout_ms = cfg
            .run_timeout_ms
            .clamp(MIN_RUN_TIMEOUT_MS, MAX_RUN_TIMEOUT_MS);
        if cfg.tool_access.is_empty() {
            cfg.tool_access = "full".to_string();
        }
        cfg
    }

    /// Reads `<hive>/job-worker.json` (hot-reloaded every loop tick) and the
    /// `KOVA_JOB_WORKER*` environment overrides.
    pub(crate) fn load() -> Self {
        let file = crate::util::hive_root()
            .ok()
            .and_then(|h| fs::read_to_string(h.join("job-worker.json")).ok())
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        let env_concurrency = std::env::var("KOVA_JOB_WORKER_CONCURRENCY").ok();
        let env_enabled = std::env::var("KOVA_JOB_WORKER").ok();
        Self::from_json_and_env(
            file.as_ref(),
            env_concurrency.as_deref(),
            env_enabled.as_deref(),
        )
    }
}

/// Cooperative stop flag + condvar used to wake sleeping worker threads.
pub(crate) struct WorkerStop {
    stopped: AtomicBool,
    lock: Mutex<()>,
    cv: Condvar,
}

impl WorkerStop {
    pub(crate) fn new() -> Self {
        Self {
            stopped: AtomicBool::new(false),
            lock: Mutex::new(()),
            cv: Condvar::new(),
        }
    }

    pub(crate) fn request_stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    /// Sleeps up to `dur`, waking early on `request_stop()`; returns true when stopped.
    pub(crate) fn wait_timeout(&self, dur: Duration) -> bool {
        if self.is_stopped() {
            return true;
        }
        let g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.cv.wait_timeout(g, dur);
        self.is_stopped()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum JobOutcomeKind {
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug)]
pub(crate) struct JobOutcome {
    pub kind: JobOutcomeKind,
    pub summary: String,
    pub error: String,
    pub session_id: Option<String>,
    pub run_id: Option<String>,
    pub turns: usize,
}

impl JobOutcome {
    pub(crate) fn completed(
        summary: String,
        session_id: Option<String>,
        run_id: Option<String>,
        turns: usize,
    ) -> Self {
        Self {
            kind: JobOutcomeKind::Completed,
            summary,
            error: String::new(),
            session_id,
            run_id,
            turns,
        }
    }

    pub(crate) fn failed(error: impl Into<String>) -> Self {
        let error = error.into();
        Self {
            kind: JobOutcomeKind::Failed,
            summary: String::new(),
            error,
            session_id: None,
            run_id: None,
            turns: 0,
        }
    }

    pub(crate) fn cancelled(reason: impl Into<String>) -> Self {
        Self {
            kind: JobOutcomeKind::Cancelled,
            summary: String::new(),
            error: reason.into(),
            session_id: None,
            run_id: None,
            turns: 0,
        }
    }
}

/// Executes one claimed job. The desktop app uses `EngineJobRunner`; unit tests
/// inject fake runners to exercise claim → run → complete/fail deterministically.
pub(crate) trait JobRunner: Send + Sync {
    fn run(&self, job: &WorkerJob, cfg: &WorkerConfig, stop: &WorkerStop) -> JobOutcome;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedRoute {
    pub route_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub secret_name: Option<String>,
}

/// Resolves the model route for a job: the job's `routedModel` (router route id)
/// when still enabled, else the worker config `provider`/`model`, else the
/// router's own selection for the job prompt.
pub(crate) fn resolve_route_for_job(
    job: &WorkerJob,
    cfg: &WorkerConfig,
    routes: &RouterConfig,
) -> Result<ResolvedRoute, String> {
    if let Some(rid) = job
        .routed_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(route) = routes.routes.iter().find(|r| r.id == rid && r.enabled) {
            return Ok(ResolvedRoute {
                route_id: Some(route.id.clone()),
                provider: route.provider.clone(),
                model: route.model.clone(),
                secret_name: route.secret_name.clone(),
            });
        }
    }
    if let (Some(provider), Some(model)) = (
        cfg.provider
            .clone()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        cfg.model
            .clone()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
    ) {
        return Ok(ResolvedRoute {
            route_id: None,
            provider,
            model,
            secret_name: cfg
                .secret_name
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        });
    }
    let req = RouteRequest {
        prompt: job.prompt.clone(),
        file_count: 2,
        estimated_tokens: 6_000,
        previous_failures: job.attempts.max(1).saturating_sub(1) as u32,
        preferred_tier: None,
        exclude_providers: vec![],
    };
    match select_route(routes, &req, &[]) {
        Ok(decision) if decision.selected.enabled => Ok(ResolvedRoute {
            route_id: Some(decision.selected.id.clone()),
            provider: decision.selected.provider.clone(),
            model: decision.selected.model.clone(),
            secret_name: decision.selected.secret_name.clone(),
        }),
        Ok(_) => Err(format!(
            "no usable model route for job #{} (all matching routes are disabled); configure provider/model in <hive>/job-worker.json",
            job.id
        )),
        Err(e) => Err(format!(
            "no usable model route for job #{}: {e}; configure provider/model in <hive>/job-worker.json",
            job.id
        )),
    }
}

/// Validates the repository the worker may execute in: an explicitly configured
/// `repoCwd` must be a trusted repository, otherwise the first trusted repo is used.
pub(crate) fn resolve_worker_repo(
    configured: Option<&str>,
    trusted: &[String],
) -> Result<PathBuf, String> {
    let canonical_trusted: Vec<PathBuf> = trusted
        .iter()
        .filter_map(|t| fs::canonicalize(t.trim()).ok())
        .filter(|p| p.is_dir())
        .collect();
    if canonical_trusted.is_empty() {
        return Err(
            "no trusted repository configured; add one via harness_trusted_repo_add before the job worker can execute jobs"
                .to_string(),
        );
    }
    match configured.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let canon = fs::canonicalize(raw)
                .map_err(|e| format!("job worker repoCwd '{raw}' is not accessible: {e}"))?;
            if !canon.is_dir() {
                return Err(format!("job worker repoCwd '{raw}' is not a directory"));
            }
            if !canonical_trusted.iter().any(|t| t == &canon) {
                return Err(format!(
                    "job worker repoCwd '{raw}' is not a trusted repository; add it via harness_trusted_repo_add first"
                ));
            }
            Ok(canon)
        }
        None => Ok(canonical_trusted[0].clone()),
    }
}

fn collapse_ws(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        collapsed.chars().take(max_chars).collect::<String>() + "…"
    }
}

fn summarize_run_text(text: &str) -> String {
    let summary = collapse_ws(text, 280);
    if summary.is_empty() {
        "completed with no text output".to_string()
    } else {
        summary
    }
}

fn worker_system_prompt(job: &WorkerJob, cfg: &WorkerConfig) -> String {
    format!(
        "You are KOVA AGENT's background job worker executing queued automation job #{} ({}). \
         Workspace: {}. Work autonomously inside the trusted repository, use the available tools to finish the task end to end, \
         never ask the user questions, and end with a concise summary of what you changed and any blockers. \
         Stay inside the repository, never print secrets or tokens, and respect the active permission mode ({}).",
        job.id,
        job.title,
        job.workspace_id,
        permission_mode_name(cfg.permission_mode)
    )
}

fn outcome_from_snapshot(snap: &EngineRunSnapshot, session_id: &str) -> JobOutcome {
    match snap.status {
        EngineRunStatus::Completed if snap.error.is_none() => JobOutcome::completed(
            summarize_run_text(&snap.text),
            Some(session_id.to_string()),
            Some(snap.run_id.clone()),
            snap.turns,
        ),
        EngineRunStatus::Cancelled => JobOutcome::cancelled(
            snap.error
                .clone()
                .unwrap_or_else(|| "run cancelled".to_string()),
        ),
        _ => {
            let err = snap.error.clone().unwrap_or_else(|| {
                let suffix = collapse_ws(&snap.text, 160);
                if suffix.is_empty() {
                    format!("run ended with status {:?}", snap.status)
                } else {
                    format!("run ended with status {:?}: {suffix}", snap.status)
                }
            });
            JobOutcome::failed(err)
        }
    }
}

fn wait_for_run_done(engine_state: &AgentEngineState, run_id: &str, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match poll_engine_run_inner(engine_state, run_id) {
            Ok(snap) if snap.done => return,
            Ok(_) => {}
            Err(_) => return,
        }
        if Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Real executor: runs the job through `agent_engine::start_engine_run_inner`
/// with the app's engine/store/harness states and waits for completion.
struct EngineJobRunner {
    app: tauri::AppHandle,
}

impl JobRunner for EngineJobRunner {
    fn run(&self, job: &WorkerJob, cfg: &WorkerConfig, stop: &WorkerStop) -> JobOutcome {
        self.run_inner(job, cfg, stop)
            .unwrap_or_else(JobOutcome::failed)
    }
}

impl EngineJobRunner {
    fn run_inner(
        &self,
        job: &WorkerJob,
        cfg: &WorkerConfig,
        stop: &WorkerStop,
    ) -> Result<JobOutcome, String> {
        let routes = load_router_config_internal().unwrap_or_else(|_| default_router_config());
        let route = resolve_route_for_job(job, cfg, &routes)?;
        let trusted = read_trusted_repos().unwrap_or_default();
        let repo = resolve_worker_repo(cfg.repo_cwd.as_deref(), &trusted)?;

        let engine_state = self.app.state::<AgentEngineState>();
        let store_state = self.app.state::<AgentStoreState>();
        let harness_lock = self.app.state::<HarnessLock>();
        let system_prompt = worker_system_prompt(job, cfg);
        let started = Instant::now();
        let handle = start_engine_run_inner(
            engine_state.inner(),
            store_state.inner(),
            Some(self.app.clone()),
            job.workspace_id.clone(),
            route.provider.clone(),
            route.model.clone(),
            repo.to_string_lossy().to_string(),
            job.prompt.clone(),
            None,
            route.secret_name.clone(),
            Some(cfg.max_turns),
            Some(cfg.permission_mode),
            Some(system_prompt),
            Some(cfg.tool_access.clone()),
            Some(harness_lock.inner()),
            Some(EngineCapabilities::default()),
            None,
            None,
            None,
            None,
        )?;
        let run_id = handle.run_id.clone();
        let session_id = handle.session_id.clone();
        let timeout = Duration::from_millis(cfg.run_timeout_ms);

        loop {
            let snap = poll_engine_run_inner(engine_state.inner(), &run_id)?;
            if snap.done {
                let outcome = outcome_from_snapshot(&snap, &session_id);
                if let Some(route_id) = route.route_id.as_deref() {
                    record_route_outcome_internal(
                        route_id,
                        outcome.kind == JobOutcomeKind::Completed,
                        started.elapsed().as_millis() as u64,
                    );
                }
                return Ok(outcome);
            }
            if stop.is_stopped() {
                let _ = cancel_engine_run_inner(engine_state.inner(), &run_id);
                wait_for_run_done(engine_state.inner(), &run_id, Duration::from_millis(SHUTDOWN_GRACE_MS));
                return Ok(JobOutcome::cancelled("job worker stopped during shutdown"));
            }
            if snap.pending_approval.is_some() || snap.pending_question.is_some() {
                let _ = cancel_engine_run_inner(engine_state.inner(), &run_id);
                wait_for_run_done(engine_state.inner(), &run_id, Duration::from_millis(SHUTDOWN_GRACE_MS));
                let what = if snap.pending_approval.is_some() {
                    "tool approval"
                } else {
                    "ask_user question"
                };
                return Ok(JobOutcome::failed(format!(
                    "run needed interactive input ({what}); the background job worker cannot answer prompts - use permissionMode 'bypass' (default) or 'accept_edits' without ask_user"
                )));
            }
            if started.elapsed() >= timeout {
                let _ = cancel_engine_run_inner(engine_state.inner(), &run_id);
                wait_for_run_done(engine_state.inner(), &run_id, Duration::from_millis(SHUTDOWN_GRACE_MS));
                return Ok(JobOutcome::failed(format!(
                    "timed out after {}s (max runTimeoutSecs); run cancelled",
                    cfg.run_timeout_ms / 1000
                )));
            }
            std::thread::sleep(Duration::from_millis(80));
        }
    }
}

fn claim_next_for_worker(
    queue: &JobQueueState,
    cfg: &WorkerConfig,
    agent_id: &str,
) -> Result<Option<WorkerJob>, String> {
    for ws in queued_workspaces(queue)? {
        if let Some(allowed) = cfg.workspaces.as_ref() {
            if !allowed.iter().any(|w| w == &ws) {
                continue;
            }
        }
        if let Some(job) = claim_next_job_for(queue, &ws, agent_id, None, JOB_WORKER_AGENT_ID)? {
            return Ok(Some(job));
        }
    }
    Ok(None)
}

fn finalize_job(
    queue: &JobQueueState,
    job: &WorkerJob,
    outcome: &JobOutcome,
    schedules_path: Option<&Path>,
) {
    let extra = json!({
        "sessionId": outcome.session_id,
        "runId": outcome.run_id,
        "turns": outcome.turns,
        "error": if outcome.error.is_empty() { Value::Null } else { Value::String(outcome.error.clone()) },
    });
    let result = match outcome.kind {
        JobOutcomeKind::Completed => complete_job_for(
            queue,
            &job.workspace_id,
            job.id,
            JOB_WORKER_AGENT_ID,
            Some(&outcome.summary),
            Some(&extra),
        ),
        JobOutcomeKind::Failed => fail_job_for(
            queue,
            &job.workspace_id,
            job.id,
            &outcome.error,
            JOB_WORKER_AGENT_ID,
            Some(&extra),
        ),
        JobOutcomeKind::Cancelled => fail_job_for(
            queue,
            &job.workspace_id,
            job.id,
            &format!("cancelled: {}", outcome.error),
            JOB_WORKER_AGENT_ID,
            Some(&extra),
        ),
    };
    let Some(path) = schedules_path else { return };
    let Some(mission_id) = job.mission_id.as_deref() else { return };
    let (status, summary) = match &result {
        Ok(done) => match done.status.as_str() {
            "completed" => ("completed".to_string(), outcome.summary.clone()),
            "failed" => (
                "failed".to_string(),
                done.last_error
                    .clone()
                    .unwrap_or_else(|| outcome.error.clone()),
            ),
            "queued" => (
                "queued".to_string(),
                format!(
                    "attempt {} failed, requeued: {}",
                    done.attempts,
                    done.last_error
                        .clone()
                        .unwrap_or_else(|| outcome.error.clone())
                ),
            ),
            other => (other.to_string(), format!("status {other}")),
        },
        Err(e) => (
            "error".to_string(),
            format!("worker could not record the result: {e}"),
        ),
    };
    if let Err(e) =
        crate::scheduler::record_job_result_for_mission(path, mission_id, job.id, &status, &summary)
    {
        eprintln!("job worker: failed to update schedules.json for mission {mission_id}: {e}");
    }
}

/// Claims and executes at most one queued job. Returns `true` when a job was
/// processed (the caller should immediately look for another), `false` when
/// the queue was empty, disabled or stopping.
pub(crate) fn worker_tick(
    queue: &JobQueueState,
    runner: &dyn JobRunner,
    cfg: &WorkerConfig,
    agent_id: &str,
    stop: &WorkerStop,
    schedules_path: Option<&Path>,
) -> Result<bool, String> {
    if stop.is_stopped() || !cfg.enabled {
        return Ok(false);
    }
    let Some(job) = claim_next_for_worker(queue, cfg, agent_id)? else {
        return Ok(false);
    };
    let outcome = runner.run(&job, cfg, stop);
    finalize_job(queue, &job, &outcome, schedules_path);
    Ok(true)
}

/// Bounded worker loop: one job at a time per thread, hot-reloading the config
/// each cycle, sleeping on the stop condvar when the queue is empty.
pub(crate) fn run_worker_loop<F>(
    queue: &JobQueueState,
    runner: &dyn JobRunner,
    cfg_provider: F,
    agent_id: &str,
    stop: &WorkerStop,
    schedules_path: Option<&Path>,
) where
    F: Fn() -> WorkerConfig,
{
    loop {
        if stop.is_stopped() {
            break;
        }
        let cfg = cfg_provider();
        if !cfg.enabled {
            stop.wait_timeout(Duration::from_millis(500));
            continue;
        }
        match worker_tick(queue, runner, &cfg, agent_id, stop, schedules_path) {
            Ok(true) => continue,
            Ok(false) => {
                stop.wait_timeout(Duration::from_millis(cfg.poll_interval_ms));
            }
            Err(e) => {
                eprintln!("job worker: {e}");
                stop.wait_timeout(Duration::from_millis(cfg.poll_interval_ms.max(500)));
            }
        }
    }
}

/// Managed Tauri state for the background job workers.
pub struct JobWorkerState {
    stop: Arc<WorkerStop>,
    done_rx: Mutex<Option<mpsc::Receiver<()>>>,
    threads: usize,
}

/// Starts `concurrency` worker threads (1..=8) against the app's job queue.
/// Concurrency is read once at startup; `enabled`, timeouts and model/repo
/// overrides are re-read from `<hive>/job-worker.json` on every loop cycle.
pub fn spawn_job_workers(app: tauri::AppHandle) -> JobWorkerState {
    let initial = WorkerConfig::load();
    let stop = Arc::new(WorkerStop::new());
    let (tx, rx) = mpsc::channel::<()>();
    let schedules_path = crate::scheduler::default_schedules_path().ok();
    let mut threads = 0usize;
    if initial.enabled {
        for idx in 0..initial.concurrency {
            let app_c = app.clone();
            let stop_c = Arc::clone(&stop);
            let tx_c = tx.clone();
            let sched = schedules_path.clone();
            let spawned = std::thread::Builder::new()
                .name(format!("kova-job-worker-{}", idx + 1))
                .spawn(move || {
                    let runner = EngineJobRunner { app: app_c.clone() };
                    let queue = app_c.state::<JobQueueState>();
                    run_worker_loop(
                        queue.inner(),
                        &runner,
                        WorkerConfig::load,
                        JOB_WORKER_AGENT_ID,
                        &stop_c,
                        sched.as_deref(),
                    );
                    let _ = tx_c.send(());
                });
            match spawned {
                Ok(_) => threads += 1,
                Err(e) => eprintln!("job worker: failed to spawn worker thread {}: {e}", idx + 1),
            }
        }
    }
    drop(tx);
    JobWorkerState {
        stop,
        done_rx: Mutex::new(Some(rx)),
        threads,
    }
}

impl JobWorkerState {
    /// Signals every worker to stop, wakes sleeping threads and waits up to
    /// `SHUTDOWN_GRACE_MS` for in-flight ticks to record their outcome. Wired to
    /// `RunEvent::Exit` together with `AgentEngineState::cancel_all()`.
    pub fn stop(&self) {
        self.stop.request_stop();
        let Ok(mut guard) = self.done_rx.lock() else {
            return;
        };
        let Some(rx) = guard.as_mut() else {
            return;
        };
        let deadline = Instant::now() + Duration::from_millis(SHUTDOWN_GRACE_MS);
        let mut remaining = self.threads;
        while remaining > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            match rx.recv_timeout(left) {
                Ok(()) => remaining -= 1,
                Err(_) => break,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job_queue::{
        enqueue_job_internal, enqueue_test_job, test_job, test_list_jobs, JobQueueState, NewJob,
    };
    use crate::router::RouteEntry;
    use std::sync::atomic::AtomicUsize;
    use std::sync::OnceLock;

    fn test_audit_path() -> &'static PathBuf {
        static AUDIT: OnceLock<PathBuf> = OnceLock::new();
        AUDIT.get_or_init(|| {
            let p = std::env::temp_dir().join(format!(
                "kova-job-worker-audit-{}.jsonl",
                std::process::id()
            ));
            let _ = fs::remove_file(&p);
            std::env::set_var("KOVA_AUDIT_LOG", &p);
            p
        })
    }

    fn audit_entries() -> Vec<Value> {
        fs::read_to_string(test_audit_path())
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .collect()
    }

    fn test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kova-job-worker-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_test_schedules(dir: &Path, missions: &[(&str, &str)]) -> PathBuf {
        let path = dir.join("schedules.json");
        let arr: Vec<Value> = missions
            .iter()
            .map(|(id, last_status)| {
                json!({
                    "id": id,
                    "name": format!("Mission {id}"),
                    "prompt": format!("prompt for {id}"),
                    "schedule": {"raw": "every 15m", "kind": "interval", "intervalSecs": 900, "hour": null, "minute": null, "weekday": null, "summary": "Every 900s"},
                    "target": "job_queue",
                    "paused": false,
                    "nextRunMs": 1000,
                    "updatedAt": 5,
                    "lastStatus": last_status,
                    "lastRunSummary": format!("Enqueued job for {id}")
                })
            })
            .collect();
        fs::write(
            &path,
            serde_json::to_string_pretty(&json!({ "schedules": arr })).unwrap(),
        )
        .unwrap();
        path
    }

    fn mission(path: &Path, id: &str) -> Value {
        let val: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        val["schedules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == id)
            .cloned()
            .unwrap_or_else(|| panic!("mission {id} missing"))
    }

    struct OkRunner {
        summary: String,
    }

    impl JobRunner for OkRunner {
        fn run(&self, _job: &WorkerJob, _cfg: &WorkerConfig, _stop: &WorkerStop) -> JobOutcome {
            JobOutcome::completed(
                self.summary.clone(),
                Some("esess-test".to_string()),
                Some("erun-test".to_string()),
                2,
            )
        }
    }

    struct FailRunner;

    impl JobRunner for FailRunner {
        fn run(&self, _job: &WorkerJob, _cfg: &WorkerConfig, _stop: &WorkerStop) -> JobOutcome {
            JobOutcome::failed("boom: provider unavailable")
        }
    }

    #[test]
    fn worker_lifecycle_claims_runs_completes_updates_schedule_and_audits() {
        let _ = test_audit_path();
        let dir = test_dir("lifecycle-ok");
        let sched = write_test_schedules(&dir, &[("m1", "queued"), ("m2", "queued")]);
        let queue = JobQueueState::in_memory();
        // Use the real enqueue path (router tagging + job_enqueued event) with a mission link.
        let job = enqueue_job_internal(
            &queue,
            NewJob {
                workspace_id: "default",
                title: "Mission m1",
                prompt: "do work for m1",
                priority: 50,
                max_retries: 2,
                mission_id: Some("m1"),
                actor: "scheduler",
            },
        )
        .expect("enqueue mission job");
        assert_eq!(job.mission_id.as_deref(), Some("m1"));
        assert_eq!(job.status, "queued");

        let cfg = WorkerConfig::default();
        let stop = WorkerStop::new();
        let runner = OkRunner { summary: "finished the task".to_string() };

        assert!(worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, Some(&sched)).unwrap());
        let done = test_job(&queue, "default", job.id);
        assert_eq!(done.status, "completed");
        assert_eq!(done.attempts, 1);
        assert_eq!(done.assigned_agent.as_deref(), Some("job-worker"));
        assert_eq!(done.mission_id.as_deref(), Some("m1"));
        assert!(done.last_error.is_none());
        // Nothing else queued → next tick is a no-op.
        assert!(!worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, Some(&sched)).unwrap());

        // schedules.json: only m1 is updated, m2 is untouched.
        let m1 = mission(&sched, "m1");
        assert_eq!(m1["lastStatus"], "completed");
        assert_eq!(m1["lastRunSummary"], format!("Job #{}: finished the task", job.id));
        let m2 = mission(&sched, "m2");
        assert_eq!(m2["lastStatus"], "queued");
        assert_eq!(m2["lastRunSummary"], "Enqueued job for m2");

        // Audit log: claimed + completed entries by the job worker with session detail.
        let entries = audit_entries();
        let claimed = entries.iter().any(|e| {
            e["category"] == "jobs" && e["action"] == "claimed" && e["actor"] == "job-worker"
                && e["detail"]["jobId"] == job.id && e["detail"]["missionId"] == "m1"
        });
        let completed = entries.iter().find(|e| {
            e["category"] == "jobs" && e["action"] == "completed" && e["actor"] == "job-worker"
                && e["detail"]["jobId"] == job.id && e["detail"]["missionId"] == "m1"
        });
        assert!(claimed, "missing audit claimed entry for job {}", job.id);
        let completed = completed.expect("missing audit completed entry");
        assert_eq!(completed["detail"]["summary"], "finished the task");
        assert_eq!(completed["detail"]["sessionId"], "esess-test");
        assert_eq!(completed["detail"]["missionId"], "m1");

        // Event stream notifications.
        let events = crate::events::event_stream_recent(Some(500));
        let ev_completed = events.iter().find(|e| {
            e.kind == "job_completed" && e.actor == "job-worker" && e.payload["jobId"] == job.id && e.payload["missionId"] == "m1"
        });
        let ev_completed = ev_completed.expect("missing job_completed event");
        assert_eq!(ev_completed.payload["summary"], "finished the task");
        assert_eq!(ev_completed.payload["sessionId"], "esess-test");
        assert!(events.iter().any(|e| {
            e.kind == "job_claimed" && e.actor == "job-worker" && e.payload["jobId"] == job.id
                && e.payload["missionId"] == "m1"
        }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn worker_retries_failed_job_then_marks_failed_and_updates_schedule() {
        let _ = test_audit_path();
        let dir = test_dir("lifecycle-fail");
        let sched = write_test_schedules(&dir, &[("m2", "queued")]);
        let queue = JobQueueState::in_memory();
        let job = enqueue_test_job(&queue, "default", "Mission m2", "prompt for m2", 1, Some("m2"));
        let cfg = WorkerConfig::default();
        let stop = WorkerStop::new();
        let runner = FailRunner;

        // Attempt 1 → requeued (attempts 1 <= max_retries 1), mission shows the retry.
        assert!(worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, Some(&sched)).unwrap());
        let first = test_job(&queue, "default", job.id);
        assert_eq!(first.status, "queued");
        assert_eq!(first.attempts, 1);
        assert_eq!(first.last_error.as_deref(), Some("boom: provider unavailable"));
        assert!(first.assigned_agent.is_none(), "requeued job releases the worker");
        let m2 = mission(&sched, "m2");
        assert_eq!(m2["lastStatus"], "queued");
        let summary = m2["lastRunSummary"].as_str().unwrap_or_default();
        assert!(summary.contains(&format!("Job #{}", job.id)), "{summary}");
        assert!(summary.contains("requeued") && summary.contains("boom"), "{summary}");

        // Attempt 2 → attempts 2 > max_retries 1 → permanently failed.
        assert!(worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, Some(&sched)).unwrap());
        let dead = test_job(&queue, "default", job.id);
        assert_eq!(dead.status, "failed");
        assert_eq!(dead.attempts, 2);
        assert_eq!(dead.assigned_agent.as_deref(), Some("job-worker"));
        assert_eq!(dead.last_error.as_deref(), Some("boom: provider unavailable"));
        let m2 = mission(&sched, "m2");
        assert_eq!(m2["lastStatus"], "failed");
        assert_eq!(m2["lastRunSummary"], format!("Job #{}: boom: provider unavailable", job.id));
        // No more work.
        assert!(!worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, Some(&sched)).unwrap());

        let entries = audit_entries();
        assert!(entries.iter().any(|e| {
            e["category"] == "jobs" && e["action"] == "requeued" && e["detail"]["jobId"] == job.id
        }));
        assert!(entries.iter().any(|e| {
            e["category"] == "jobs" && e["action"] == "failed" && e["detail"]["jobId"] == job.id
                && e["detail"]["status"] == "failed"
        }));
        let events = crate::events::event_stream_recent(Some(500));
        assert!(events.iter().any(|e| e.kind == "job_failed" && e.payload["jobId"] == job.id && e.payload["status"] == "failed"));
        let _ = fs::remove_dir_all(&dir);
    }

    struct SlowRunner {
        in_flight: AtomicUsize,
        max_in_flight: AtomicUsize,
        delay_ms: u64,
        saw_stop: AtomicBool,
    }

    impl JobRunner for SlowRunner {
        fn run(&self, job: &WorkerJob, _cfg: &WorkerConfig, stop: &WorkerStop) -> JobOutcome {
            let cur = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(cur, Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_millis(self.delay_ms);
            while Instant::now() < deadline {
                if stop.is_stopped() {
                    self.saw_stop.store(true, Ordering::SeqCst);
                    self.in_flight.fetch_sub(1, Ordering::SeqCst);
                    return JobOutcome::cancelled("stopped");
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            JobOutcome::completed(format!("job {} done", job.id), None, None, 1)
        }
    }

    #[test]
    fn worker_loop_bounds_concurrency_and_stops_cleanly() {
        let _ = test_audit_path();
        let queue = Arc::new(JobQueueState::in_memory());
        for i in 0..6 {
            enqueue_test_job(&queue, "company", &format!("job {i}"), "do it", 1, None);
        }
        let runner = Arc::new(SlowRunner {
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            delay_ms: 40,
            saw_stop: AtomicBool::new(false),
        });
        let stop = Arc::new(WorkerStop::new());
        let cfg = WorkerConfig {
            concurrency: 2,
            poll_interval_ms: MIN_POLL_INTERVAL_MS,
            enabled: true,
            ..WorkerConfig::default()
        };
        let mut handles = Vec::new();
        for _ in 0..2 {
            let q = Arc::clone(&queue);
            let r = Arc::clone(&runner);
            let s = Arc::clone(&stop);
            let c = cfg.clone();
            handles.push(std::thread::spawn(move || {
                run_worker_loop(&q, r.as_ref(), || c.clone(), JOB_WORKER_AGENT_ID, &s, None);
            }));
        }

        // Wait for all six jobs to finish.
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let jobs = test_list_jobs(&queue, "company");
            if jobs.len() == 6 && jobs.iter().all(|j| j.status == "completed") {
                break;
            }
            assert!(Instant::now() < deadline, "jobs did not complete in time: {:?}", jobs.iter().map(|j| (j.id, j.status.clone())).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(10));
        }
        let jobs = test_list_jobs(&queue, "company");
        assert_eq!(jobs.len(), 6);
        assert_eq!(jobs.iter().filter(|j| j.assigned_agent.as_deref() == Some("job-worker")).count(), 6);
        let max = runner.max_in_flight.load(Ordering::SeqCst);
        assert!((1..=2).contains(&max), "concurrency bound violated: max in flight {max}");

        // Stop: both loops exit promptly and no longer claim new jobs.
        stop.request_stop();
        for h in handles {
            h.join().expect("worker thread joins cleanly");
        }
        assert_eq!(runner.in_flight.load(Ordering::SeqCst), 0);
        let late = enqueue_test_job(&queue, "company", "late job", "after stop", 1, None);
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(test_job(&queue, "company", late.id).status, "queued");
    }

    struct BlockingRunner {
        started: Arc<AtomicBool>,
    }

    impl JobRunner for BlockingRunner {
        fn run(&self, _job: &WorkerJob, _cfg: &WorkerConfig, stop: &WorkerStop) -> JobOutcome {
            self.started.store(true, Ordering::SeqCst);
            while !stop.is_stopped() {
                std::thread::sleep(Duration::from_millis(5));
            }
            JobOutcome::cancelled("job worker stopped during shutdown")
        }
    }

    #[test]
    fn worker_shutdown_requeues_in_flight_job_and_exits() {
        let _ = test_audit_path();
        let dir = test_dir("shutdown");
        let sched = write_test_schedules(&dir, &[("m3", "queued")]);
        let queue = Arc::new(JobQueueState::in_memory());
        let job = enqueue_test_job(&queue, "default", "Mission m3", "prompt for m3", 2, Some("m3"));
        let runner = Arc::new(BlockingRunner { started: Arc::new(AtomicBool::new(false)) });
        let stop = Arc::new(WorkerStop::new());
        let cfg = WorkerConfig { poll_interval_ms: MIN_POLL_INTERVAL_MS, ..WorkerConfig::default() };

        let (q, r, s, c) = (Arc::clone(&queue), Arc::clone(&runner), Arc::clone(&stop), cfg.clone());
        let sched_c = sched.clone();
        let handle = std::thread::spawn(move || {
            run_worker_loop(&q, r.as_ref(), || c.clone(), JOB_WORKER_AGENT_ID, &s, Some(&sched_c));
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !runner.started.load(Ordering::SeqCst) {
            assert!(Instant::now() < deadline, "runner never started");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(test_job(&queue, "default", job.id).status, "running");

        let t0 = Instant::now();
        stop.request_stop();
        handle.join().expect("worker loop exits after stop");
        assert!(t0.elapsed() < Duration::from_secs(3), "shutdown took {:?}", t0.elapsed());

        let after = test_job(&queue, "default", job.id);
        assert_eq!(after.status, "queued", "in-flight job is requeued for a later run");
        assert_eq!(after.attempts, 1);
        let err = after.last_error.unwrap_or_default();
        assert!(err.contains("cancelled"), "{err}");
        let m3 = mission(&sched, "m3");
        assert_eq!(m3["lastStatus"], "queued");
        assert!(m3["lastRunSummary"].as_str().unwrap_or_default().contains("cancelled"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_parsing_env_overrides_and_clamps_bounds() {
        let d = WorkerConfig::from_json_and_env(None, None, None);
        assert!(d.enabled);
        assert_eq!(d.concurrency, 1);
        assert_eq!(d.poll_interval_ms, DEFAULT_POLL_INTERVAL_MS);
        assert_eq!(d.max_turns, DEFAULT_MAX_TURNS);
        assert_eq!(d.run_timeout_ms, DEFAULT_RUN_TIMEOUT_MS);
        assert_eq!(d.permission_mode, PermissionMode::Bypass);
        assert_eq!(d.tool_access, "full");
        assert!(d.provider.is_none() && d.model.is_none() && d.workspaces.is_none());

        let file = json!({
            "enabled": true,
            "concurrency": 99,
            "pollIntervalMs": 1,
            "maxTurns": 0,
            "runTimeoutSecs": 1,
            "permissionMode": "accept_edits",
            "toolAccess": "auto",
            "provider": " openrouter ",
            "model": "deepseek/deepseek-chat",
            "secretName": "openrouter_api_key",
            "repoCwd": "C:/repo",
            "workspaces": ["company", "../bad", "", "default", "company"]
        });
        let c = WorkerConfig::from_json_and_env(Some(&file), None, None);
        assert!(c.enabled);
        assert_eq!(c.concurrency, MAX_CONCURRENCY);
        assert_eq!(c.poll_interval_ms, MIN_POLL_INTERVAL_MS);
        assert_eq!(c.max_turns, MIN_MAX_TURNS);
        assert_eq!(c.run_timeout_ms, MIN_RUN_TIMEOUT_MS);
        assert_eq!(c.permission_mode, PermissionMode::AcceptEdits);
        assert_eq!(c.tool_access, "auto");
        assert_eq!(c.provider.as_deref(), Some("openrouter"));
        assert_eq!(c.model.as_deref(), Some("deepseek/deepseek-chat"));
        assert_eq!(c.secret_name.as_deref(), Some("openrouter_api_key"));
        assert_eq!(c.repo_cwd.as_deref(), Some("C:/repo"));
        assert_eq!(c.workspaces, Some(vec!["company".to_string(), "default".to_string(), "company".to_string()]));

        // Env overrides win over the file; invalid env values are ignored.
        let e = WorkerConfig::from_json_and_env(Some(&file), Some("3"), Some("off"));
        assert_eq!(e.concurrency, 3);
        assert!(!e.enabled);
        let e2 = WorkerConfig::from_json_and_env(Some(&json!({"enabled": false})), Some("nope"), Some("on"));
        assert_eq!(e2.concurrency, 1);
        assert!(e2.enabled);
        let p = WorkerConfig::from_json_and_env(Some(&json!({"permissionMode": "PLAN", "pollIntervalMs": 999999})), None, None);
        assert_eq!(p.permission_mode, PermissionMode::Plan);
        assert_eq!(p.poll_interval_ms, MAX_POLL_INTERVAL_MS);
        assert_eq!(permission_mode_name(PermissionMode::Bypass), "bypass");
    }

    fn job_with_route(route: Option<&str>) -> WorkerJob {
        WorkerJob {
            id: 42,
            workspace_id: "default".into(),
            title: "t".into(),
            prompt: "Fix the failing parser test in the repo".into(),
            status: "running".into(),
            priority: 50,
            attempts: 1,
            max_retries: 2,
            assigned_agent: Some("job-worker".into()),
            routed_model: route.map(str::to_string),
            last_error: None,
            created_at: 1,
            updated_at: 2,
            mission_id: None,
        }
    }

    #[test]
    fn route_resolution_prefers_job_route_then_worker_config_then_router() {
        let routes = default_router_config();
        let first: &RouteEntry = &routes.routes[0];

        // 1. Job routed_model matching an enabled route wins.
        let job = job_with_route(Some(&first.id));
        let r = resolve_route_for_job(&job, &WorkerConfig::default(), &routes).expect("job route");
        assert_eq!(r.route_id.as_deref(), Some(first.id.as_str()));
        assert_eq!(r.provider, first.provider);
        assert_eq!(r.model, first.model);
        assert_eq!(r.secret_name, first.secret_name);

        // 2. Unknown routed_model falls back to worker config provider/model.
        let cfg = WorkerConfig {
            provider: Some("openrouter".into()),
            model: Some("deepseek/deepseek-chat".into()),
            secret_name: Some("openrouter_api_key".into()),
            ..WorkerConfig::default()
        };
        let r = resolve_route_for_job(&job_with_route(Some("removed-route")), &cfg, &routes).expect("config route");
        assert_eq!(r.route_id, None);
        assert_eq!(r.provider, "openrouter");
        assert_eq!(r.model, "deepseek/deepseek-chat");
        assert_eq!(r.secret_name.as_deref(), Some("openrouter_api_key"));

        // 3. No routed_model and no config → router's own selection for the prompt.
        let r = resolve_route_for_job(&job_with_route(None), &WorkerConfig::default(), &routes).expect("router route");
        let selected_id = r.route_id.clone().expect("router selected a route");
        assert!(routes.routes.iter().any(|x| x.id == selected_id && x.enabled && x.provider == r.provider && x.model == r.model));

        // 4. All routes disabled and no config → actionable error.
        let disabled = RouterConfig {
            routes: routes
                .routes
                .iter()
                .map(|x| RouteEntry { enabled: false, ..x.clone() })
                .collect(),
            ..routes.clone()
        };
        let err = resolve_route_for_job(&job_with_route(Some(&first.id)), &WorkerConfig::default(), &disabled)
            .expect_err("no usable route");
        assert!(err.contains("no usable model route"), "{err}");
        assert!(err.contains("job-worker.json"), "{err}");
    }

    #[test]
    fn repo_resolution_requires_trusted_repository() {
        let t1 = test_dir("repo-trusted");
        let t2 = test_dir("repo-untrusted");
        let c1 = fs::canonicalize(&t1).unwrap();
        let c2 = fs::canonicalize(&t2).unwrap();
        let trusted = vec![c1.to_string_lossy().to_string()];

        // No configured repo → first trusted repo.
        assert_eq!(resolve_worker_repo(None, &trusted).unwrap(), c1);
        // Configured trusted repo → canonical path.
        assert_eq!(
            resolve_worker_repo(Some(t1.to_string_lossy().as_ref()), &trusted).unwrap(),
            c1
        );
        // Configured untrusted repo → rejected.
        let err = resolve_worker_repo(Some(t2.to_string_lossy().as_ref()), &trusted).unwrap_err();
        assert!(err.contains("not a trusted repository"), "{err}");
        // No trusted repos at all → rejected.
        let err = resolve_worker_repo(None, &[]).unwrap_err();
        assert!(err.contains("no trusted repository configured"), "{err}");
        // Inaccessible configured repo → rejected.
        let err = resolve_worker_repo(Some("Z:\\kova-missing-repo-xyz"), &trusted).unwrap_err();
        assert!(err.contains("not accessible"), "{err}");
        // Extra trusted entries are matched canonically, not just via the first one.
        let trusted2 = vec![c1.to_string_lossy().to_string(), c2.to_string_lossy().to_string()];
        assert_eq!(resolve_worker_repo(Some(t2.to_string_lossy().as_ref()), &trusted2).unwrap(), c2);
        let _ = fs::remove_dir_all(&t1);
        let _ = fs::remove_dir_all(&t2);
    }

    #[test]
    fn worker_respects_workspace_allow_list_and_ignores_cancelled_jobs() {
        let _ = test_audit_path();
        let queue = JobQueueState::in_memory();
        let company = enqueue_test_job(&queue, "company", "c1", "p", 1, None);
        let default = enqueue_test_job(&queue, "default", "d1", "p", 1, None);
        let cancelled = enqueue_test_job(&queue, "company", "c2", "p", 1, None);
        crate::job_queue::test_cancel_job(&queue, "company", cancelled.id);
        let cfg = WorkerConfig {
            workspaces: Some(vec!["company".into()]),
            ..WorkerConfig::default()
        };
        let stop = WorkerStop::new();
        let runner = OkRunner { summary: "ok".into() };
        // Only company's queued job is claimed (default is filtered out, cancelled is skipped).
        assert!(worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, None).unwrap());
        assert_eq!(test_job(&queue, "company", company.id).status, "completed");
        assert_eq!(test_job(&queue, "default", default.id).status, "queued");
        assert_eq!(test_job(&queue, "company", cancelled.id).status, "cancelled");
        assert!(!worker_tick(&queue, &runner, &cfg, JOB_WORKER_AGENT_ID, &stop, None).unwrap());

        // Without the allow-list, the default-workspace job is claimed too.
        let cfg_all = WorkerConfig::default();
        assert!(worker_tick(&queue, &runner, &cfg_all, JOB_WORKER_AGENT_ID, &stop, None).unwrap());
        assert_eq!(test_job(&queue, "default", default.id).status, "completed");
    }
}
