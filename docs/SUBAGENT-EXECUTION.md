# Isolated subagent execution (`spawn_subagent`, `execute: true`) — Issue #429

`spawn_subagent` (`src-tauri/src/agent_engine.rs`, child-loop logic in `src-tauri/src/subagent_exec.rs`) previously ignored its `execute` flag and always returned a static JSON handoff packet. With `execute: true` it now runs a **bounded, isolated, read-only child `run_agent_loop`** and returns the child's final summary plus tool metrics.

## Tool arguments

| Argument | Type | Behaviour |
|---|---|---|
| `task` | string (required) | Focused subtask description; becomes the child's only user message. |
| `execute` | boolean, default `false` | `false` keeps the legacy handoff packet (backward compatible). `true` runs the child loop. |
| `maxTurns` | number, optional | Child turn cap, clamped to `1..=8` (default `8`). |
| `timeoutSecs` | number, optional | Wall-clock timeout, clamped to `5..=600` seconds (default `180`). |
| `agent` | string, optional | Custom persona name (`.kova/agents`, `.claude/agents`, global folders). The persona prompt is added to the child system prompt; a non-empty persona `tools:` list becomes the child's tool allow-list. |
| `worktree` | boolean, optional | Existing isolated git worktree creation; when `execute: true`, the child runs inside the worktree path instead of the parent repo root. |
| `taskId`, `files` | optional | As before (`files` adds outlines to the packet). |

## Child loop bounds

- **Isolated context** — the child starts from an empty message history: only its task prompt. It uses `store: None`, so it writes no events into the parent session, and its session id is `<parent>::subagent-<taskId>`.
- **Read-only / scoped tool tier** — the child model request is sent with `ToolTier::ReadOnly`, so function schemas contain only read-only tools (`read_file`, `list_dir`, `glob_files`, `search_text`, `git_status_diff`, `lsp_diagnostics`, `read_image`, read-only memory/session/todo readers, `web_search`, `web_fetch`, browser read tools, MCP read tools). Mutating tools (`write_file`, `edit_file`, `run_command`, `apply_patch`, `spawn_subagent`, `ask_user`, …) are not offered. At execution time the loop runs in `PermissionMode::Plan` with an auto-deny approval closure, so any non-read-only call is blocked with `Blocked: Plan mode is read-only…` even if the model hallucinates one.
- **Persona allow-list** — when a custom persona declares `tools:`, the loop additionally blocks any tool outside that list (`Blocked: tool 'x' is not allowed for this subagent (allowed tools: …)`) and the child system prompt lists the allowed tools.
- **Turn cap** — `maxTurns` (≤ 8). Hitting it returns status `limited` (`turnLimitReached: true`) with whatever summary text exists.
- **Timeout** — a watcher thread (`kova-subagent-watch`) raises the child's cancellation flag at `timeoutSecs`; the in-flight model request observes it and aborts. The tool then fails with `spawn_subagent execution failed: Subagent timed out after Ns (timeoutSecs limit); child run cancelled after K turn(s)`.
- **Cancellation propagation** — the child shares the parent's cancel flag: the watcher raises the child flag when the parent is cancelled, and the wrapper refuses any model call once the parent is cancelled. The tool fails with `…Subagent cancelled: the parent run was cancelled`; the parent loop then stops at its next cancellation checkpoint. Pre-cancelled parents never start the child.
- **Recursion cap** — executing children carry `SubagentExecCtx.depth + 1`; only depth `0` (the top-level run) may start an executing child. A child calling `spawn_subagent` with `execute: true` gets `nested spawn_subagent execution is not allowed (max depth 1)…`; `execute: false` packet building still works.

## Result shape

`execute: false` returns the same packet as before (no new keys). `execute: true` returns the packet with additional fields:

```json
{
  "taskId": "exec-1",
  "task": "…",
  "executed": true,
  "readOnly": true,
  "status": "completed",
  "summary": "final child answer (trimmed to 4000 chars)",
  "turnLimitReached": false,
  "turns": 2,
  "maxTurns": 8,
  "timeoutSecs": 180,
  "elapsedMs": 1234,
  "toolMetrics": {
    "total": 2, "ok": 1, "failed": 1,
    "byTool": { "read_file": { "calls": 1, "ok": 1, "failed": 0 },
                "write_file": { "calls": 1, "ok": 0, "failed": 1 } }
  },
  "usage": { "inputTokens": 45, "outputTokens": 14, "totalTokens": 59 },
  "error": null
}
```

On failure (timeout, cancellation, provider error) the tool returns `spawn_subagent execution failed: <reason>` so the parent model sees the exact error as a failed tool outcome.

## Wiring

- `start_engine_run_inner` builds a `SubagentExecCtx` per attempt (`protocol`, `base_url`, `model`, `secret`, key/provider labels, effort) and passes it through `LoopOptions.subagent_exec`.
- `run_agent_loop_with_options` forwards it to `execute_gated_tool` and the parallel read-only batch; `execute_tool_with_runtime_for_session` receives it as an optional parameter (`None` from `execute_tool*` helpers/tests).
- `LoopOptions.tool_allowlist` carries the optional persona allow-list; the parallel read-only batch skips tools outside the allow-list so they go through the gated path and get blocked with a clear message.
- `ToolTier::ReadOnly` filters schemas for the OpenAI-compatible, Gemini and Anthropic request builders through `filter_tools_for_tier`.

## Tests (`cargo test --lib`)

`subagent_exec::tests` (fake scripted model closures, no network):

- `limits_parse_clamp_turn_cap_and_timeout`
- `exec_ctx_depth_gates_nested_spawns`
- `child_loop_runs_with_clean_history_read_only_tools_and_returns_metrics` — child's first model call sees only the task (no parent history), read_file runs, write_file is blocked, repo untouched, metrics/usage correct
- `child_loop_enforces_turn_cap_allowlist_and_untrusted_guard` — `maxTurns=3` status `limited`, persona allow-list blocks `list_dir`, child system prompt includes persona + allow-list
- `child_loop_cancellation_propagates_from_parent` — mid-tool-call parent cancel, pre-armed cancel (model never called), in-flight cancel observed via child flag
- `child_loop_timeout_cancels_a_blocked_model_call` — timeout raises the child cancel flag and returns the timeout error promptly
- `child_loop_propagates_model_errors`

`agent_engine::tests`:

- `spawn_subagent_execute_true_runs_isolated_read_only_child_over_loopback_model` — real `execute_tool_with_runtime_for_session` + loopback SSE mock: asserts the request schemas are read-only only, the first request is system + task only, read_file output reaches the model, the write is blocked, result JSON has summary/toolMetrics/usage, and no file is written
- `spawn_subagent_execute_guards_context_depth_and_cancellation` — missing context error, `execute:false` packet unchanged, depth-1 nested execution blocked, pre-cancelled parent never connects
- `read_only_tool_tier_schemas_and_prompt_exclude_mutating_tools` — ReadOnly tier includes read-only tools and excludes every mutating/interactive tool across OpenAI, Gemini and Anthropic schema builders; default ReadOnly prompt text
- existing `spawn_subagent_tool_returns_context_packet` still passes (`execute` omitted → legacy packet)
