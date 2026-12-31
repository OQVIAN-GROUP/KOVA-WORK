# Headless CLI (`kova run`)

KOVA includes a non-interactive terminal mode for scripts, CI, and piped
workflows. It runs the same Rust tool-calling engine as the desktop app but
never initializes Tauri or opens a desktop window.

## Build

```bash
cargo build --manifest-path src-tauri/Cargo.toml --bin kova
# binary: src-tauri/target/debug/kova   (or target/release/kova)
```

The desktop binary (`kova-agent`) accepts the same `run` subcommand. You can
also copy or symlink the compiled binary to a directory on your `PATH` as
`kova`.

## Usage

```text
kova run [OPTIONS] [PROMPT...]
echo "prompt or context" | kova run [OPTIONS]
kova sessions list [--cwd <DIR>] [--json]
kova sessions show <id> [--json]
kova doctor [--cwd <DIR>] [--json]
```

| Option | Description |
| --- | --- |
| `--cwd <DIR>` | Repository/working directory (default: current directory). The directory is added to the trusted repository list for the run. |
| `--model <MODEL>` | Model id. Defaults to the selected provider's default model. |
| `--provider <PROVIDER>` | Provider id (default: `openai-api`). Supports built-in, Secret Vault-backed, custom, and project-config providers. |
| `--permission-mode <MODE>` | `plan`, `ask`, `manual`, `accept_edits`, or `bypass`. Defaults to the saved workspace setting (`ask` when none is saved). |
| `--session <ID>` | Resume a specific session by id from the shared SQLite session store. |
| `--continue` | Resume the most recent CLI session whose repository matches `--cwd`. Mutually exclusive with `--session`. |
| `--agent <NAME>` | Apply a discovered persona (`.kova/agents`, `.claude/agents`, global) or project `agent` definition by name. |
| `--effort <LEVEL>` | Reasoning/effort level: `auto`, `low`, `medium`, or `high`. |
| `--max-turns <N>` | Maximum agent turns for this run (positive integer). |
| `--output <PATH>` | Atomically write the final agent output text to `PATH` (creates parent directories, same-directory temp + rename). |
| `--json` | Emit newline-delimited JSON (NDJSON) events to stdout (also supported by `sessions` and `doctor`). |
| `-h`, `--help` | Show CLI help. |

### Session and diagnostics subcommands

| Command | Description |
| --- | --- |
| `kova sessions list [--cwd <DIR>] [--json]` | List stored CLI sessions, optionally filtered to the repository directory. |
| `kova sessions show <id> [--json]` | Show a session summary and its event timeline. |
| `kova doctor [--cwd <DIR>] [--json]` | Print the engine diagnostics report (platform, tools, repo stack, MCP pool, sandbox). |

If no positional prompt is supplied, piped stdin becomes the prompt. If a
positional prompt is supplied and stdin is piped, stdin is appended as
context (up to 1 MiB). Piped input is never read from an interactive terminal.

Headless runs cannot answer interactive approval or question gates. Pending
approval requests are automatically denied, and pending questions cancel the
run, so scripts never hang waiting for a desktop dialog.

## Examples

```bash
# Single prompt in the current repository
kova run "summarize this repository"

# Explicit workspace and provider/model
kova run --cwd ~/src/my-app --provider anthropic-api --model claude-sonnet-4-6 \
  "fix the failing test and run the smallest check"

# Prompt from stdin
echo "list the public API and suggest one improvement" | kova run --cwd .

# Use a diff as context for a review
git diff | kova run --cwd . "review this patch for regressions"

# Machine-readable event stream for CI
kova run --cwd . --json --permission-mode ask "update the changelog" \
  | while IFS= read -r line; do echo "$line" | jq -c '{type, status: (.status // .snapshot.status), text: (.text // .snapshot.text)}'; done

# Resume the most recent session for this repo across separate invocations
kova run --cwd . --continue "now add regression tests"

# Resume an explicit session and write the final answer atomically
kova run --session esess_abc123 --agent reviewer --effort high \
  --max-turns 8 --output /tmp/review.md "review the last commit"

# Inspect sessions and run diagnostics
kova sessions list --cwd .
kova sessions list --cwd . --json
kova sessions show esess_abc123
kova doctor --json
```

## JSON event stream

With `--json`, stdout contains exactly one JSON object per line:

- `{"type":"run_started","runId":"...","sessionId":"...","provider":"...","model":"...","cwd":"...","permissionMode":"..."}`
- `{"type":"run_update", ...engine snapshot fields...}` emitted whenever the snapshot changes while running
- `{"type":"approval_denied","runId":"...","callId":"...","tool":"..."}` when an interactive approval was denied automatically
- `{"type":"question_cancelled",...}` when a non-interactive input question caused cancellation
- `{"type":"result","runId":"...","sessionId":"...","status":"completed","text":"...","usage":{...},"error":null,"exitCode":0}`
- `{"type":"error","message":"..."}` for runtime failures

Human-readable mode prints the final agent text to stdout and diagnostics
to stderr.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Run completed (`completed` or `limited` status) |
| `1` | Runtime/engine failure (`failed`, `incomplete`, startup error, invalid trust/network error) |
| `2` | Invalid CLI usage, invalid flag values, unknown agent, missing prompt/stdin, or unresolvable session |
| `130` | Run cancelled |

Invalid commands, flags, or values are rejected before any Tauri/WebKit
initialization and print a clear message to stderr.

## Configuration and credentials

The CLI reads the same settings and project config as the app: `~/.kova/config.json`,
workspace `.kova/settings.json`, and compatible `.claude/settings.json`,
`opencode.json`, and project `provider` / `agent` / `permission` blocks.
Provider API keys remain in the Secret Vault (or the provider's environment
variable); never pass raw keys on the command line.
