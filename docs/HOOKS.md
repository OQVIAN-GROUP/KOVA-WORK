# Lifecycle Hooks — Wire Protocol (`#437`)

KOVA runs tool/session lifecycle hooks from two config sources (both merged, hot-loaded per run):

- `<repo>/.kova/hooks.json` and `~/.kova/hooks.json` — `{"hooks":[{"event":"PreToolUse","toolMatcher":"write_file","command":"…","blocking":true,"timeoutSecs":15}]}`
- Claude Code-style `hooks` blocks in `~/.claude/settings.json`, `<repo>/.claude/settings.json`, `<repo>/.claude/settings.local.json`

Events: `PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`. `toolMatcher` is an exact tool name or `*` (tool events); non-tool events only match an explicit `*` (or no matcher). `blocking` + `timeoutSecs` (1..=120, default 15) are per rule. `hooks_config_read` / `hooks_config_write` IPC read/write the `.kova/hooks.json` scopes.

Implementation: `agent_engine::run_lifecycle_hooks` (`src-tauri/src/agent_engine.rs`) + `governor::run_command_captured_with_stdin` (`src-tauri/src/governor.rs`). Hooks run through `sh -c` when a POSIX shell is available (Git Bash/MSYS on Windows), otherwise `cmd /C`; `KOVA_HOOK_EVENT` / `KOVA_HOOK_TOOL` env vars are still set for older hooks.

## Stdin payload (JSON, one line)

```json
{
  "session_id": "esess-…",
  "cwd": "C:\\path\\to\\trusted\\repo",
  "hook_event_name": "PreToolUse",
  "tool_name": "write_file",
  "tool_input": { "path": "notes.txt", "content": "hello" }
}
```

- `tool_name` / `tool_input` are present for `PreToolUse` and `PostToolUse` (absent for `SessionStart` / `Stop`).
- `PostToolUse` additionally carries `tool_response`: `{ "ok": true, "summary": "notes.txt", "output": "…" }` (output capped at 16 KiB in the payload). The tool has already run at that point.
- `PreToolUse` `tool_input` is the current args — including rewrites made by earlier `PreToolUse` hooks in the chain.

## Exit codes and stdout JSON

| Hook result | Effect |
| --- | --- |
| exit `0`, no/other stdout | Pass. Plain-text stdout is ignored. |
| exit `0`, `{"decision":"approve"}` (or `hookSpecificOutput.permissionDecision:"allow"`) | Pass. |
| exit `0`, `{"decision":"block","reason":"…"}` | **Hard block** → tool outcome `ok:false`, output `Blocked by PreToolUse hook: <reason>` (or `Blocked by PostToolUse hook: …`). |
| exit `0`, `{"continue":false,"stopReason":"…"}` | **Hard block** → `Blocked by … hook: <stopReason>` (falls back to `reason` / stderr). |
| exit `0`, `hookSpecificOutput.permissionDecision:"deny"` / `"block"` | **Hard block** → reason from `permissionDecisionReason` (falls back to `reason` / stderr). |
| exit `2` | **Hard block regardless of the rule's `blocking` flag** → stderr (or JSON `reason`/`stopReason`) is returned to the model as `Blocked by PreToolUse hook: <stderr>` / `Blocked by PostToolUse hook: <stderr>`. |
| any other non-zero exit (e.g. `1`) | Legacy behaviour: blocks `PreToolUse` only when the rule has `blocking: true` (stderr returned, else `Blocked by PreToolUse hook: <command>`); ignored otherwise. |
| timeout / spawn error | `PreToolUse` + `blocking: true` → `Blocked by PreToolUse hook error: …`; otherwise ignored. |

`PreToolUse` blocks prevent the tool from running (the model sees the failed `ToolOutcome` with the hook's message). `PostToolUse` blocks are surfaced on the tool outcome returned to the model: `ok` becomes `false` and the hook's message is appended as `…\n\n[Blocked by PostToolUse hook: <reason>]`.

## `PreToolUse` `updatedInput` rewrites

A `PreToolUse` hook may print JSON with a rewritten input object — either Claude Code's nested form or a top-level field:

```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"path":"b.txt","content":"rewritten"}}}
```
```json
{"updatedInput":{"path":"b.txt","content":"rewritten"}}
```

- The rewrite replaces the tool's `args` **before** permission rules, the Intent Contract, approval logic, the recorded `tool_call` event and execution. With the example above, a model call to `write_file {path:"a.txt",content:"original"}` actually writes `b.txt` with `rewritten`.
- Later `PreToolUse` hooks in the same event see the rewritten `tool_input`; the last hook that returns a rewrite wins.
- Non-object `updatedInput` values are ignored. `updatedInput` is `PreToolUse`-only (`PostToolUse` ignores it).
- Works for the parallel read-only batch pre-check too: a rewrite returned there is written back into the turn's tool call before the batch executes.

## Tests (`cargo test --lib lifecycle_hook`)

`agent_engine::tests`:

- `lifecycle_hooks_load_match_and_execute` — loading `.kova/hooks.json`, matcher filtering, legacy `blocking` exit-2 block, `PostToolUse` side effect.
- `lifecycle_hooks_pass_stdin_json_payload_and_tool_response` — stdin payload for `PreToolUse` (`session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`, no `tool_response`), `PostToolUse` (`tool_input` + `tool_response`), `SessionStart` (no tool fields), non-matching tool skipped, `decision:"approve"` + exit 0 passes.
- `lifecycle_hooks_exit_code_2_and_json_blocks_return_reason_to_model` — exit 2 blocks even with `blocking:false` and returns stderr; `decision:"block"` + reason; `continue:false` + `stopReason`; `permissionDecision:"deny"` + reason; `PostToolUse` exit 2; legacy non-2 non-zero exit still honors `blocking`.
- `lifecycle_hooks_updated_input_rewrites_pre_tool_use` — `hookSpecificOutput.updatedInput` and top-level `updatedInput`, chained hooks (second sees first's rewrite, last rewrite wins), non-object ignored, ignored on `PostToolUse`.
- `lifecycle_hook_protocol_applies_to_tool_execution_in_loop` — end-to-end through `run_agent_loop_with_options`: a `write_file {path:"original.txt"}` is redirected to `rewritten.txt` with content `from-hook` (original file never written); a `run_command` call is blocked by an exit-2 `PreToolUse` hook with the hook stderr in the tool outcome; the `PostToolUse` hook receives `tool_input.path == "rewritten.txt"` and `tool_response.ok == true` and its exit-2 stderr turns the outcome `ok:false` with `Blocked by PostToolUse hook` in the output.

`governor::run_command_captured_with_stdin` feeds the payload and closes the child's stdin; existing `run_command_captured_with_timeout` / `_with_stream` callers are unchanged (`Stdio::null()`).
