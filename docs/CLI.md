# Headless CLI (`kova run`)

KOVA includes a non-interactive terminal mode for scripts, CI, and piped
workflows. It runs the same Rust tool-calling engine as the desktop app but
never initializes Tauri or opens a desktop window.

## Install

**Linux / macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.ps1 | iex
```

For CI pull-request workflows, see [GITHUB-ACTION.md](./GITHUB-ACTION.md). For editor setup, see [EDITOR-INTEGRATION.md](./EDITOR-INTEGRATION.md).

## Build from source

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
kova acp
kova tui [--cwd <DIR>] [--model <MODEL>] [--provider <PROVIDER>] [--permission-mode <MODE>] [--session <ID>] [--daemon [--url <URL>] [--token <TOKEN>]]
kova skill list [--cwd <DIR>] [--json]
kova skill add <SOURCE> [--name <SLUG>] [--repo] [--cwd <DIR>]
kova mcp list [--cwd <DIR>] [--json]
kova mcp add <ID> (--command <CMD> [--arg <A>...] | --url <URL>) [--cwd <DIR>]
kova bug-report [--cwd <DIR>] [--session <ID>] [--output <PATH>]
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

### Platform subcommands

| Command | Description |
| --- | --- |
| `kova acp` | Run the stdio JSON-RPC 2.0 Agent Client Protocol server (see [EDITOR-INTEGRATION.md](./EDITOR-INTEGRATION.md)). |
| `kova skill list [--cwd <DIR>] [--json]` | List discovered skills from repo and global skill directories. |
| `kova skill add <SOURCE> [--name <SLUG>] [--repo] [--cwd <DIR>]` | Install a skill from a local path, `SKILL.md` file, or `https://` git URL (secret-scrubbed atomic write). |
| `kova mcp list [--cwd <DIR>] [--json]` | List configured MCP servers from `.kova/mcp.json` (env keys only; secret values are redacted). |
| `kova mcp add <ID> (--command <CMD> [--arg <A>...] \| --url <URL>) [--cwd <DIR>]` | Add or update an MCP server entry atomically in `.kova/mcp.json`. |
| `kova bug-report [--cwd <DIR>] [--session <ID>] [--output <PATH>]` | Export a redacted JSON diagnostic bundle for troubleshooting. |
| `kova login [openrouter\|github] [--no-browser]` | Connect OpenRouter (OAuth PKCE) or GitHub (device flow) and save credentials directly into the encrypted Secret Vault. |
| `kova stats [--days <N>] [--workspace <WS>] [--json]` | Show run, token, prompt-cache hit rate, speed, estimated cost, and cache savings analytics. |

If no positional prompt is supplied, piped stdin becomes the prompt. If a
positional prompt is supplied and stdin is piped, stdin is appended as
context (up to 1 MiB). Piped input is never read from an interactive terminal.

Headless runs cannot answer interactive approval or question gates. Pending
approval requests are automatically denied, and pending questions cancel the
run, so scripts never hang waiting for a desktop dialog.

## Interactive TUI (`kova tui`)

`kova tui` opens a full-screen terminal UI backed by the local engine by default, or attached to a shared `kova daemon` with `--daemon` / `--url` + `--token` (or `KOVA_DAEMON_TOKEN`).

- **Streaming markdown & diffs**: assistant output streams live with markdown headings, code blocks and inline code styling; completed tool file changes render colorized unified diffs inline.
- **Tool approvals**: `permission_request` blocks show an approval card; press `y` (allow once), `a` (allow edits when available), `n` (deny), or use `←`/`→` + `Enter`.
- **Cancel & steer**: `Esc` or `/cancel` cancels the active run; `Tab` toggles prompt/steer focus and `Enter` sends `session/steer` guidance mid-turn.
- **Keyboard navigation**: `Up`/`Down` recall prompt history, `PgUp`/`PgDn` scroll the transcript, `Ctrl+C` quits and restores the terminal.
- **Slash commands**: `/help`, `/new`, `/clear`, `/cancel`, `/steer <text>`, `/model <id>`, `/mode <mode>`, `/quit`.
- **Non-interactive smoke**: `--once <PROMPT>` runs one prompt without full-screen raw mode.

```bash
# Local engine
kova tui --cwd .

# Attach to a running daemon
kova daemon --print-token          # copy token
kova tui --daemon --token "$KOVA_DAEMON_TOKEN"
```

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

# Editor protocol, skills, MCP, and redacted diagnostics
kova acp
kova skill list --cwd .
kova skill add ./my-skill --repo --cwd .
kova mcp add my-server --command npx --arg -y --arg @example/mcp-server --cwd .
kova mcp list --cwd . --json
kova bug-report --cwd . --session esess_abc123 --output /tmp/kova-report.json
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

## Shared Daemon, Attach & Offline Replay (v0.10.5+)

### `kova daemon`

Starts the authenticated loopback runtime host (`127.0.0.1` only) without launching the desktop UI. The CSPRNG bearer token stays strictly in memory and is only printed if `--print-token` is passed explicitly.

```bash
kova daemon [--port <PORT>] [--print-token]
```

### `kova run --daemon`

Submits a headless run to an already running loopback daemon (`POST /v1/runs`) and tails `GET /v1/runs/:id/stream` instead of spinning up a separate in-process engine. Requires `--token <TOKEN>` or `KOVA_DAEMON_TOKEN`.

```bash
kova run --daemon http://127.0.0.1:48129 --token "$KOVA_DAEMON_TOKEN" "summarize src-tauri/src/lib.rs"
```

### `kova attach`

Attaches to an existing session or live run over SSE (`GET /v1/sessions/:id/stream` or `GET /v1/runs/:id/stream`). Without `--token` / `KOVA_DAEMON_TOKEN`, session attach falls back to local SQLite event replay.

```bash
kova attach <ID> [--run] [--url <URL>] [--token <TOKEN>] [--after-seq <N>] [--json]
```

### `kova replay`

Exports a hash-chained SQLite session or replays a saved `SessionRecording` JSON file offline through permission taint checks and compaction budgets with zero API cost.

```bash
kova replay <SESSION_ID> [--from-file <PATH>] [--export <PATH>] [--permission-mode <MODE>] [--compact-budget <BYTES>] [--json]
```
