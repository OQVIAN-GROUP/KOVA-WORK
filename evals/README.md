# KOVA AGENT — Evals & Benchmarks Lab

Owner: `@hsaif2208-a11y` (`evals/` lane, [Issue #4](https://github.com/OQVIAN-GROUP/KOVA-WORK/issues/4)).

> Issue #4 closeout index (deliverables, merged PRs, evidence, follow-ups): [`../skills/ISSUE-4-CLOSEOUT.md`](../skills/ISSUE-4-CLOSEOUT.md).

This folder contains two complementary evaluation layers:

1. **Built-in context benchmarks (Rust backend):** `evals_run`, `evals_benchmark_context`, `evals_history`, and `evals_compare` in `src-tauri/src/evals.rs`, surfaced in the **Evals** screen. `evals_run` executes a fixed 3-case suite (`repo_map`, `trim_output`, `symbol_search`) and persists runs to `<hive>/eval-history.json`; `evals_benchmark_context` measures cold vs cached `ox_repo_map` latency and `ox_trim_output` byte savings. The latest recorded baseline lives in [`baselines/context-baseline.md`](baselines/context-baseline.md).
2. **Reproducible coding-task suite (this folder):** six self-contained coding tasks for comparing models/CLIs (Claude, Codex, Gemini, OpenCode, ...). It is plain JSON/Python/JS with no external dependencies, so it runs anywhere Python 3 and Node are available and is **not** wired into the backend IPC.

> No model score is claimed unless it comes from a real run recorded in [`SCOREBOARD.md`](SCOREBOARD.md) / [`scoreboard/runs/`](scoreboard/runs/) with commands and telemetry. Blocked provider calls are recorded as `BLOCKED`, never as 0% task failures.

## Coding-task suite layout

```text
evals/
├── README.md                  ← this file
├── run_evals.py               ← task runner: list / self-check / prepare / verify
├── run_scoreboard.py          ← weekly automated model sweep via OpenCode CLI
├── cost_efficiency.py         ← builds/updates cost-per-task tracker from run JSON
├── run_grounded_benchmark.py  ← grounded prompt-quality/hallucination benchmark runner
├── run_ox_ctx_eval.py         ← regression evals for ox_repo_map / ox_symbol_search / ox_trim_output
├── ox-ctx/
│   ├── README.md              ← thresholds and usage (issue #79)
│   ├── baseline.json          ← latest measured baseline (real run)
│   └── baseline.md            ← human-readable baseline summary
├── grounded/
│   ├── benchmark.json         ← 18 grounded Q&A/coding cases with rubric patterns
│   ├── README.md              ← benchmark protocol and metrics
│   ├── SCORING.md             ← cross-model scoring sheet + baseline summary
│   └── baseline-2026-12-25.json ← first recorded baseline pass
├── SCOREBOARD.md              ← weekly model scoreboard + rules
├── COST-EFFICIENCY.md         ← cost-per-task tracker template, real sample, weekly recommendations
├── scoreboard/
│   ├── weekly-scoreboard.csv  ← append-only CSV for weekly runs
│   ├── cost-efficiency.csv    ← task type/model/turns/duration/pass/cost tracker
│   ├── task-types.json        ← task_id -> task_type category mapping
│   └── runs/                  ← raw per-run JSON telemetry (sanitized)
├── baselines/
│   ├── context-baseline.json  ← raw evals_run / evals_benchmark_context data
│   └── context-baseline.md    ← human-readable baseline summary
└── tasks/
    └── <task-id>/
        ├── task.json          ← prompt, tokenTarget, checks
        ├── fixture/           ← starting workspace given to the model
        ├── solution/          ← reference solution (never copied by `prepare`)
        └── tests/             ← hidden checks; overlaid only by `verify`/`self-check`
```

### Task suite (6 tasks)

| ID | Language | Level | Token target (total / output) | What it tests |
| --- | --- | --- | --- | --- |
| `py-lease-glob` | Python | medium | 9,000 / 2,500 | Lease pattern normalization (`..`, `\`, trailing `/`, case-sensitivity) and deduplicated conflict results. |
| `js-debounce` | JavaScript | easy | 8,000 / 2,500 | Trailing-edge debounce: latest args, `this` binding, `cancel()`, `flush()`, `pending()`. |
| `py-secure-slice` | Python | medium | 10,000 / 3,000 | Reject path traversal/absolute paths/symlink escapes; clamp line range and 400-line cap. |
| `js-log-trimmer` | JavaScript | medium | 11,000 / 3,500 | Strip ANSI codes, collapse duplicate lines, prioritize diagnostics under `maxLines`, report omitted count. |
| `py-semver-bump` | Python | easy | 8,000 / 2,500 | Strict `+0.0.1` patch bump, atomic `package.json` update, CLI exit codes, no write on error. |
| `js-request-gate` | JavaScript | easy | 7,000 / 2,000 | Latest-request token gate for out-of-order async responses (`next`, `isCurrent`, `invalidate`). |

### Token targets

`tokenTarget.maxTotalTokens` is the per-attempt budget for total tokens reported by the harness (input + output + cache read); `tokenTarget.maxOutputTokens` is the output-token budget. Correctness is decided only by `checks`; token targets are a scoring budget used to compare efficiency (a task can pass but exceed its token target). Targets are initial estimates from task size — update them transparently in PR notes if real baselines show they are unrealistic.

## Runner commands

```bash
# List tasks and token targets
python evals/run_evals.py list
python evals/run_evals.py list --json

# Validate the suite: every fixture must FAIL its checks and every reference
# solution must PASS them (no model/API needed)
python evals/run_evals.py self-check

# Materialize a clean model workspace (fixture ONLY — tests and solution are hidden)
python evals/run_evals.py prepare js-log-trimmer /tmp/kova-eval-trimmer

# Verify a workspace after the model finishes (overlays hidden tests, then runs checks)
python evals/run_evals.py verify js-log-trimmer /tmp/kova-eval-trimmer

# Automated weekly sweep via OpenCode CLI (checkpoints JSON after every run)
python evals/run_scoreboard.py \
  --out evals/scoreboard/runs/2026-12-24-weekly.json --timeout 240

# Free-only subset / single task / resumed run
python evals/run_scoreboard.py --families OpenCode --tasks js-request-gate \
  --out /tmp/scoreboard-smoke.json
python evals/run_scoreboard.py --out evals/scoreboard/runs/2026-12-24-weekly.json --resume
```

Notes:

- On Windows use `py` or `python`; `<placeholder>` commands are resolved by the runner (`{python}` → current interpreter, `{node}` → `node` on `PATH`).
- `prepare` copies **only** `fixture/` into the workspace, so a model never sees `tests/` or the reference `solution/`; `verify` overlays `tests/` after the model exits. `prepare` refuses to write into a non-empty directory.
- `self-check` is the reproducibility gate for this suite; run it before changing any task.
- `run_scoreboard.py` runs each model in a fresh temp workspace with `opencode run --standalone --format json --auto`, sums `step_finish` tokens/cost, then verifies with hidden tests. Provider quota errors (`provider.quota` / HTTP 402 before any step) are recorded as `status: "blocked"` and excluded from pass-rate denominators; the model is not retried for remaining tasks in that sweep.

## Weekly auto-run model set

`run_scoreboard.py` defaults to these models (edit `DEFAULT_MODELS` or pass `--families` to narrow):

| Scoreboard family | Default model | CLI route |
| --- | --- | --- |
| Claude | `tokenharbor/claude-sonnet-5.5` | OpenCode CLI (tokenharbor) |
| Codex (OpenAI GPT family) | `tokenharbor/gpt-6-luna` | OpenCode CLI (tokenharbor) |
| Gemini | `tokenharbor/gemini-3.8-flash` | OpenCode CLI (tokenharbor) |
| OpenCode | `opencode/deepseek-v4.1-flash-free` | OpenCode CLI (free) |
| OpenCode | `opencode/mimo-v2.6-flash-free` | OpenCode CLI (free) |
| OpenCode | `opencode/big-pickle` | OpenCode CLI (free) |

No literal Codex CLI / GPT-5-Codex model is present on this machine; the Codex-family row uses an OpenAI GPT model through the OpenCode CLI and records the exact model ID. Paid tokenharbor models require an active plan or wallet balance; when the account balance cannot cover a model the provider returns HTTP 402 (`provider.quota`) and the scoreboard marks that family **BLOCKED** rather than faking a score. Free OpenCode models still run normally.

### Grounded prompt-quality & hallucination benchmark

```bash
python3 evals/run_grounded_benchmark.py validate
python3 evals/run_grounded_benchmark.py run --model <provider/model> \
  --jobs 4 --out evals/grounded/baseline-<date>.json
```

18 repo-grounded cases with `any`/`none` rubric patterns catch invented paths, IPC names, ports/limits, and failure behavior. See [`grounded/README.md`](grounded/README.md) and the cross-model scoring sheet in [`grounded/SCORING.md`](grounded/SCORING.md).

### Cost-per-task efficiency tracker

```bash
# After a scoreboard sweep (or any run JSON with the same `results` shape):
python evals/cost_efficiency.py --run evals/scoreboard/runs/<YYYY-MM-DD>-weekly.json
```

Reads completed `results` (skips `status: "blocked"` probes), maps each task via `scoreboard/task-types.json` into `small_edit` / `bug_fix` / `multi_file_refactor` / `review`, upserts rows into `scoreboard/cost-efficiency.csv` with turns, duration, pass/fail, tokens, actual cost USD, cost per task/pass/1k tokens, and prints a per-category best-value summary. See [`COST-EFFICIENCY.md`](COST-EFFICIENCY.md) for the reusable template, the 12-run real sample table, and the weekly recommendations.

### Metric definitions

- **Pass rate (%)** = verified task passes ÷ tasks attempted × 100 (blocked-before-execution probes are excluded from both numerator and denominator and shown as BLOCKED).
- **Total tokens** = `inputTokens + outputTokens + reasoningTokens (folded into outputTokens) + cacheReadTokens`, matching the fields in `src-tauri/src/usage.rs`.
- **Cache hit %** = `cacheReadTokens ÷ (inputTokens + cacheReadTokens) × 100` from the CLI `step_finish` telemetry.
- **Tokens saved (%)** = `(1 − totalTokens ÷ referenceTokens) × 100`, where `referenceTokens` is the recorded total tokens for the same task from `--reference-model` (default `opencode/deepseek-v4.1-flash-free`; record any different baseline explicitly). Negative values mean the run used more tokens than the baseline. This is a relative efficiency metric, not an absolute cost guarantee. For context-only measurements, `ox_trim_output` savings are reported separately as `trim_saved_pct` from `evals_run` / ox-ctx output.

## Model run protocol (manual or custom CLI)

1. Pick a task and prepare a fresh workspace with `run_evals.py prepare <task> <dest>` (fixture only).
2. Start the model/CLI inside `<dest>` with the task prompt from `evals/tasks/<task>/task.json` (plus the short workspace/budget instruction used by `run_scoreboard.py`). Do not give it `solution/` or `tests/`.
3. Capture token usage from the harness:
   - OpenCode JSON events: sum `step_finish.part.tokens` (`input`, `output`, `reasoning`, `cache.read`, `cache.write`) and `cost`.
   - KOVA: ingest the agent's JSONL log with `usage_ingest_jsonl({ workspaceId, agentId, path, modelHint })` and read `usage_summary({ workspaceId })` for `totalTokens`, `cacheReadTokens`, `cacheHitPct`, `totalCostUsd`.
   - Other CLIs: use their reported usage totals for `input_tokens`, `output_tokens`, `cache_read_tokens`.
4. Run `run_evals.py verify <task> <dest>` and record pass/fail. If a test was skipped (for example symlink creation is unavailable on Windows without privileges), record the skip in `notes` rather than counting it silently.
5. Append one row per model/run to [`scoreboard/weekly-scoreboard.csv`](scoreboard/weekly-scoreboard.csv), save raw JSON under [`scoreboard/runs/`](scoreboard/runs/), and summarize the week in [`SCOREBOARD.md`](SCOREBOARD.md).

## Baseline

See [`baselines/context-baseline.md`](baselines/context-baseline.md) for the recorded cold/cached `ox_repo_map` timings, files scanned, repo-map bytes, and `ox_trim_output` byte savings, plus the raw JSON in [`baselines/context-baseline.json`](baselines/context-baseline.json).

## Platform CLI smoke (v0.10+, Issue #491)

`platform_cli_smoke.py` is a dependency-free (Python 3 stdlib) reproducible check for the headless `kova` CLI surface added across the v0.10 platform work (`kova acp`, `kova login`, `kova skill`, `kova mcp`, `kova bug-report`, `kova stats`; #478–#482).

```bash
# Auto-discovers the binary (KOVA_BIN, CARGO_TARGET_DIR/{debug,release},
# src-tauri/target/{debug,release}, or kova on PATH):
python3 evals/platform_cli_smoke.py

# Explicit binary + machine-readable report:
python3 evals/platform_cli_smoke.py --kova-bin src-tauri/target/debug/kova \
  --json-out automations/evidence/issue491-platform-cli-smoke.json

# Also run the #481 OAuth loopback mock-HTTP tests and #480 background-subagent
# Rust tests through cargo (slow; needs a built test profile):
python3 evals/platform_cli_smoke.py --rust-harness
```

Offline checks (all must PASS): `kova doctor`; `--help` lists `acp/login/skill/mcp/bug-report/stats`; `skill list --json`; `mcp list/add/list` against a throwaway workspace (verifies `.kova/mcp.json`); `bug-report` redacted JSON bundle; `stats --json`; and an **ACP loopback harness** that spawns `kova acp` and completes a JSON-RPC `initialize` handshake over NDJSON stdio.

`kova login openrouter|github` is recorded **BLOCKED** by default: the live flows are interactive (browser PKCE / GitHub device flow) and need a client id + human. The protocol success/pending/denied paths are covered by the injectable loopback mock-HTTP Rust tests from #481, and background-subagent safety by the #480 tests — run them with `--rust-harness` (or `KOVA_RUST_HARNESS=1`); a missing cargo/toolchain is reported BLOCKED, never faked.

A real recorded run (Windows 11, debug `kova.exe` v0.10.4, 2026-01-02) is saved as `automations/evidence/issue491-platform-cli-smoke.json`; the `--rust-harness` run is `issue491-platform-cli-smoke-rust.json`.

## Offline Replay Eval Suite (v0.10.5+, Issue #508)

`evals/run_replay_eval.py` is a zero-API-cost, Python 3 stdlib regression suite that replays the 4 golden sanitized session recordings under `evals/recordings/` through `kova replay --from-file <PATH> --json`:

- `taint-escalation.json` — verifies untrusted `web_fetch` taints the session at turn 0 and forces approval on `run_command` in turn 1 under `accept_edits`.
- `compaction-budget.json` — verifies pruning + budget compaction saves >1,500 bytes under `--compact-budget 1024`.
- `tampered-chain.json` — verifies `chainVerified: false` is preserved and surfaced.
- `clean-readonly-plan.json` — verifies read-only tools in `plan` mode require zero approvals.

```bash
# Schema-only check (no compiled binary required; runs in CI evals-automations job)
python3 evals/run_replay_eval.py self-check

# Full replay regression check against the built kova binary (runs in CI cli-smoke-check job)
python3 evals/run_replay_eval.py --kova-bin src-tauri/target/debug/kova \
  --json-out automations/evidence/issue508-replay-eval.json
```

## Contributing

Adding a task, grounded case, or scoring run? See [`CONTRIBUTING.md`](CONTRIBUTING.md). Skills are covered in [`../skills/CONTRIBUTING.md`](../skills/CONTRIBUTING.md).
