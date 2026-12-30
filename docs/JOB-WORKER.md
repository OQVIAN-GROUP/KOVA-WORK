# Background Job Worker (Issue #427)

`src-tauri/src/job_worker.rs` runs a bounded background worker pool inside the KOVA AGENT desktop process. It claims queued jobs from `jobs.db` (enqueued by the routine scheduler via `scheduler_run_now` / `dispatch_due_missions`, the GitHub webhook bridge, or the Jobs screen's `job_enqueue`) and executes each one through the real agent engine (`agent_engine::start_engine_run_inner`).

Before this worker existed, jobs stayed in `queued` forever unless someone clicked through the Jobs screen manually; scheduler missions only recorded `last_status: "queued"` with `Enqueued job #N`.

## Lifecycle

1. **Claim** — `job_claim_next`-equivalent DB transition (`queued → running`, `assigned_agent = "job-worker"`, `attempts += 1`) across every workspace that has queued jobs (optionally restricted by config), publishing `job_claimed` on the event stream and writing a `jobs/claimed` audit entry.
2. **Run** — `EngineJobRunner` resolves the model route, the repository and the engine bounds, then starts an engine run in the app's `AgentEngineState` / `AgentStoreState` / `HarnessLock` and polls it until done.
3. **Record** — `job_completed` (or `job_failed`, which re-queues while `attempts <= max_retries` and marks `failed` after that) is applied through `complete_in_conn` / `fail_in_conn`, with a `job_completed` / `job_failed` event-stream notification and a `jobs/completed` / `jobs/requeued` / `jobs/failed` audit entry (including `jobId`, `workspaceId`, `attempts`, `missionId`, `sessionId`, `runId`, `turns`, summary/error).
4. **Schedule feedback** — when the job carries a `mission_id` (set by the scheduler bridge), `scheduler::record_job_result_for_mission` updates `last_status` and `last_run_summary` (`Job #<id>: ...`) for that mission in `schedules.json`: `completed`, `failed`, `queued` (attempt failed, requeued) or `error`. Corrupt `schedules.json` files are left untouched and reported on stderr.

## Execution bounds

- **Trusted repository only** — `repoCwd` from worker config must be one of the trusted repos (`harness_trusted_repo_add`); when unset, the first trusted repo is used. No trusted repo or an untrusted configured path fails the job with an actionable `last_error` instead of running elsewhere.
- **Model route** — the job's `routedModel` (router route id) when that route is still enabled, else the worker config `provider`/`model`/`secretName`, else the router's own selection for the prompt. Successful/failed runs feed `router_record_outcome` health stats when a route was used.
- **Permission mode** — `permissionMode` from worker config, default `bypass` (matching `PermissionMode::default()`); `plan`, `manual`, `ask`, `accept_edits` are accepted. The worker never auto-answers approvals or `ask_user` questions: if a run asks for interactive input it is cancelled and the job fails with an explanatory error instead of hanging.
- **Turn and time limits** — `maxTurns` (1..=50, default 12) and `runTimeoutSecs` (5..=7200, default 600); on timeout the run is cancelled and the job fails with `timed out after Ns`.
- **Concurrency** — 1..=8 worker threads (default 1); each thread handles at most one job at a time.
- **Shutdown** — `RunEvent::Exit` calls `JobWorkerState::stop()` (stop flag + condvar wake, waits up to 2.5 s for in-flight ticks) and the existing `AgentEngineState::cancel_all()` cancels active runs; an interrupted in-flight job is re-queued with `last_error: "cancelled: job worker stopped during shutdown"`.

## Configuration

Optional `<hive>/job-worker.json` (hot-reloaded every loop tick except `concurrency`/`enabled`, which are read at startup):

```json
{
  "enabled": true,
  "concurrency": 2,
  "pollIntervalMs": 1500,
  "maxTurns": 12,
  "runTimeoutSecs": 600,
  "permissionMode": "bypass",
  "toolAccess": "full",
  "provider": null,
  "model": null,
  "secretName": null,
  "repoCwd": null,
  "workspaces": null
}
```

- `enabled` defaults to `true`; set `false` (or `KOVA_JOB_WORKER=0`) to keep jobs queued without executing them.
- `KOVA_JOB_WORKER_CONCURRENCY=<n>` overrides `concurrency` (clamped 1..=8) at startup.
- `workspaces` (optional) limits the worker to the listed workspace ids (`[A-Za-z0-9_-]{1,64}`); omitted means any workspace with queued jobs.
- `KOVA_AUDIT_LOG=<path>` overrides the audit-log path (used by tests/portable runs).

## Schema

`jobs.db` gains a nullable `mission_id TEXT` column (auto-migrated with `ALTER TABLE` for existing databases). `WorkerJob` exposes it as `missionId`; the scheduler's `dispatch_due_missions` and `scheduler_run_now` set it when enqueuing, and the worker uses it to update `schedules.json`.

## Tests

`cargo test --lib` covers the lifecycle without network or app handles (fake `JobRunner`s):

- claim → run → complete, `schedules.json` `lastStatus`/`lastRunSummary`, audit log and `job_completed` event;
- claim → failed → requeued → failed (retry exhaustion), schedule feedback for both attempts, audit `requeued`/`failed`, `job_failed` event;
- bounded concurrency (2 threads, 6 jobs, max in-flight ≤ 2) and clean shutdown (threads exit, no new claims after stop);
- shutdown during an in-flight job requeues it (`attempts` kept, `cancelled:` error) and the loop exits;
- config parsing/clamping and `KOVA_JOB_WORKER*` env overrides;
- route resolution (job route → worker config → router selection → actionable error);
- trusted-repo resolution (configured untrusted / missing trusted / inaccessible paths rejected);
- workspace allow-list and cancelled-job skipping;
- `scheduler::record_job_result_for_mission` updates only the target mission and refuses corrupt files.
