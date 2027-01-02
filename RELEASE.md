# KOVA AGENT v0.10.5

Current release: **`v0.10.5`**
Repository: https://github.com/OQVIAN-GROUP/KOVA-WORK

## What Improved in v0.10.5 (Linux, Windows & CLI)

- **Desktop Navigation, Project Browsing & Workbench UX (PR #489, PR #499, PR #512):** Reorganized desktop navigation, legacy workspace project migration, faster project browsing, AI Team task-to-engine wiring, platform security audit fixes, and new Runtime Status, Hybrid Memory Inspection, and Offline Replay Audit screens.
- **Interactive TUI & VS Code ACP Extension (PR #505, PR #506):** Full-screen `kova tui` with approvals and slash commands (aligned to daemon port `48129` with live SSE approval/question events and session fork/revert/delete/answer routes), plus a thin VS Code ACP chat extension with diff and approval controls.
- **Pluggable Execution Backends & Hardened Containers (PR #507):** Added `ExecutionBackend` (`local`, `worktree`, `container`) with 6 curated read-only/network-none Docker/Podman profiles, command timeouts, and Docker/Podman CI smoke checks.
- **Engine Architecture, Middleware & Offline Replay:** Concurrent ACP cancel/steer/approve/EOF, daemon SSE session handoff (`kova run --daemon`, `kova attach`, `kova daemon`, `kova replay`), local 128-dim hybrid memory (FTS5 + RRF), `EventBus`, `ToolRegistry`, composable `TurnMiddleware` pipeline, offline replay evaluation suite (`evals/run_replay_eval.py`), and modular `compaction`/`web_tools` submodules.
- **Prompt-Cache, Sandbox & Sync Hardening:** Threshold-gated stale tool-output pruning (`>=65%`) to preserve provider prompt caches, model `run_command` env injection blocklist (`LD_PRELOAD`/`DYLD_*`/`NODE_OPTIONS`), pin-protected atomic turn checkpoints (`refs/kova-checkpoints/`) capturing tracked + untracked files with clean `/rewind`, and encrypted cross-device sync bundles (`kova sync export|import`).
- **Verification & Docs (PR #490, PR #491, PR #494, PR #495):** DeskDive MCP observe/action verification, lab/platform CLI smoke tests, refreshed `docs/ARCHITECTURE.md`, `docs/CLI.md`, `docs/QA-MATRIX.md`, and Source-Available license badge.

## What Improved in v0.10.4 (Linux, Windows & CLI)

- **Workspace AI Team & Desktop Operations (PR #469, PR #483):** Added workspace AI Team profiles (`AgentAvatar`, `AgentRelay`, `TeamHierarchy`, `AgentSelect`, `ProviderModel`), `ProviderLogin` UI, `BackgroundSubagents` view, `UsageEfficiency` analytics view, `PlanApproval` workflow, atomic rewind database updates, gateway settings improvements, and connected desktop operations, authentication, and diagnostics screens.
- **ACP Server Hardening (#478 / #484):** Hardened `kova acp` (`src-tauri/src/bin/kova_acp.rs`) with `session/load`, embedded `resource` context extraction, `Content-Length` framing alongside NDJSON, and loopback E2E tests.
- **Persistent LSP Hardening (#479):** Added 15-minute idle TTL eviction, project-level custom `lsp` server command/args overrides, `document_symbols` action, server args in persistent session keys, and mock-stdio JSON-RPC integration tests.
- **Subagent Worktree Safety & Cancellation (#480):** Added safe worktree merge helper with clean-tree checks and conflict aborts, graceful cancellation of background subagents on exit, and loopback E2E tests for `background: true` + `subagent_status`.
- **OAuth & CLI Integration Tests (#481):** Added injectable OAuth base URLs with offline loopback mock-HTTP tests for OpenRouter PKCE & GitHub device flow, plus CLI integration tests.
- **CI Smoke Checks & Eval Cache Telemetry (#482):** Added CI steps for `scripts/install.sh`, `extensions/vscode/extension.js`, `evals/run_kova_eval.py self-check`, and `kova` CLI smoke build, plus `cacheReadTokens` and cache-hit rate % reporting in `evals/run_kova_eval.py`.

## What Improved in v0.10.3 (Linux, Windows & CLI)

- **Multi-Model Engine & Protocol Parity:** Added protocol-native reasoning and thought-signature round-tripping (`TurnProviderState`), Gemini tool JSON Schema sanitization, native OpenAI `/v1/responses` API (encrypted reasoning items, flat tool schemas, `prompt_cache_retention: "24h"`), 5-tier strictly-unique fuzzy `edit_file`, multi-family profiles/context windows, and seamless mid-run cross-protocol failover.
- **Autonomous Coding & Subagent Upgrades:** Added auxiliary-LLM semantic compaction with live mid-run compaction events (`compacting`/`auto_compacted`), concurrent and background git-worktree code-writing subagents (`background: true`, `subagent_status`, 16-default / 24-max turn cap, auto-cleanup on empty diffs), per-turn git checkpoints + file rewind backend (`engine_session_rewind_files`), and auxiliary-LLM post-task skill & memory distillation.
- **Persistent LSP, Search & Memory:** Added persistent JSON-RPC 2.0 LSP client manager (`rust-analyzer`, `typescript-language-server`, `pyright-langserver`) with warm instant post-edit diagnostics and `lsp_query` agent tool, SQLite FTS5 BM25 indexing on `agent_events`, and chat-only global memory injection with untrusted-data approval guards.
- **Platform, Editor & Distribution:** Added native `kova acp` stdio JSON-RPC 2.0 server, zero-dep VS Code extension (`extensions/vscode/`), official GitHub Action (`.github/actions/kova-action/`), `kova skill`, `kova mcp`, `kova bug-report`, `kova login` (OpenRouter PKCE & GitHub device flow), `kova stats` cache/cost analytics, 1-line POSIX/PowerShell installers, Homebrew formula template, and standalone CLI release builds with `SHA256SUMS.txt`.
- **Frontend & Export:** Added secret-scrubbed standalone HTML session export (`sessionHtmlExport.ts`), IPC wrappers for git rewind / OAuth / analytics, and file-filter search + keyboard navigation (`ArrowUp`/`ArrowDown`/`j`/`k`) in `FileChangePane`.
- **Verification:** `598` Rust lib tests, `cargo clippy --all-targets --no-deps -- -D warnings` (0 warnings), `520/520` frontend tests, `vite build`, and `npm run check:links` passing.

## What Improved in v0.10.2 (Linux & Windows)

- **Nested Instructions & Custom Subagent Personas (#449):** Auto-loads nested `AGENTS.md` files for touched subdirectories and discovers custom subagent persona definitions (`instruction_files.rs`).
- **Project JSON Configuration (#450):** Parses and merges workspace/user JSON project config files for provider overrides, agent definitions, and permission rules (`project_config.rs`) without mutating global config.
- **Headless `kova run` CLI (#451):** Adds standalone `kova` binary (`src-tauri/src/bin/kova.rs`) with piped stdin, `--json` NDJSON event output, and zero Tauri/WebKit startup overhead (`docs/CLI.md`).
- **Opt-In Post-Task Skill & Memory Distillation (#452):** Opt-in post-run review that saves reusable skills and deduplicated preference notes with secret scrubbing and matching `harness` section reset parity.
- **Allowlisted Messaging Gateway Bridge (#453):** Deny-by-default allowlisted routing for Telegram, Discord, Slack, and WhatsApp with signature verification, per-chat/thread session continuity, and Vault key references.
- **Adaptive Desktop Effects & Backend Controls (#448):** Reduces startup work, adapts visual effects to frame time, adds provider filters, MCP resource/prompt preview dialog, and repository settings controls.
- **Verification:** `522` Rust lib + `3` `ox-ctx` tests, `cargo clippy -- -D warnings` (0 warnings), `518/518` frontend tests, and `vite build` passing.

## What Improved in v0.10.1 (Linux & Windows)

- **Resilient Recovery & Live Retry UX:** Automatic in-loop recovery for thinking/output-token exhaustion and truncated tool arguments, mid-reply `length`/`max_tokens`/`MAX_TOKENS` auto-continuation (up to 2 turns), and live inline retry status banner with ticking countdown (`Retrying in Xs · attempt #N/5`).
- **Repo-Layered Settings & Permission Enforcement:** 3-tier settings (`global → repo → local`) with escalation guard, `PermissionRules` (`allow`/`ask`/`deny` with `deny > ask > allow`) merged from `.claude`/`.kova` settings files, and all new knobs (`defaultPermissionMode`, `commandTimeoutSecs`, `inlineOutputCapBytes`, `auxiliaryModel`, `fallbackProviders`, `customProviders`, `env`) wired end-to-end across engine and Settings UI with matching section resets.
- **Streamable HTTP MCP, Resources & Prompts:** Streamable HTTP MCP client with warm session pooling and SSE parsing, 4 read-only MCP engine tools (`mcp_list_resources`, `mcp_read_resource`, `mcp_list_prompts`, `mcp_get_prompt`), and **Resources** / **Prompts** inspection buttons in Extensions UI.
- **Multimodal Vision, PDF Reads & Parallel Execution:** End-to-end image attachments and visual `read_file` across Gemini/Anthropic/OpenAI protocols, PDF text extraction in `read_file`, mixed-turn contiguous parallel read-only tool execution with per-thread child handles and hook/rule parity, per-session shell `cwd` & safe `export`/`unset` persistence, and scrubbed disk overflow across read/search/diff/fetch tools.
- **Verification:** `499` Rust lib + `3` `ox-ctx` tests, `cargo clippy -- -D warnings` (0 warnings), `510/510` frontend tests, and `vite build` passing.

## What Improved in v0.10.0 (Linux & Windows)

- **Signed In-App Auto-Updater:** Embedded Tauri v2 minisign updater public key, automated `.sig` + `latest.json` release publishing, live download percentage progress (`updater:progress`), and automatic `app.restart()` in Settings → Updates.
- **MCP, Hooks, Search & Memory Backend:** Full MCP `inputSchema` + `env`/`headers` maps and workspace `.mcp.json` auto-discovery; zero-key Exa MCP `web_search`; stoppable `start_preview` via `bg_logs`/`bg_stop`; `session_search` and `create_skill` tools; prompt caching for Anthropic & OpenRouter; scheduler `jobs.db` dispatch + "Run now"; Settings-driven `auto_compact_threshold_pct`, `default_reasoning_effort`, and `preferred_search_provider`; Windows-compatible lifecycle hook execution.
- **Desktop Rendering, Performance & Chat UX (PR #432, PR #433):** New radial `ComposerContextMeter` with token breakdown & reasoning-effort controls, `effort_guidance` forwarding, memoized turn rendering & idle status polling optimizations, query-bounded BM25 codebase search, collapsible reasoning drawer, `"Updated memory"` pill, `/compact <focus>` with token stats, sent-image lightbox, real session fork, Memory/Identity file editor (`MEMORY.md`, `USER.md`, `SOUL.md`, `TOOLS.md`), Per-Model Prompt Overrides editor (`~/.kova/prompts/<family>.md`), and all 508 frontend tests + 475 Rust lib tests + `clippy -D warnings` passing.

## What Improved in v0.9.6 (Linux & Windows)

- **Free & open-weight model supercharger:** live 48 KB compaction budget and hard per-turn tool-call caps (`4` tools/turn) for `OpenWeight`/free models, plus live transient `429`/`503`/`529` retry backoff (`1500` / `3500` / `6000` ms).
- **Resilient tool-call parsing:** XML `<tool_call>{...}</tool_call>` fallback and known-tool fenced JSON fallback, leaked `<think>`/`<reasoning>` tag stripping, and hallucinated tool-name alias normalization (`bash` → `run_command`, `str_replace` → `edit_file`, `grep` → `search_text`, `view_file` → `read_file`).
- **Smarter argument cleanup & editing:** snake_case boolean/integer aliases (`dry_run`, `start_line`, `end_line`, `replace_all`, `outline_only`, `symbols_only`, `max_depth`), backtick/`./` path cleanup, `$ ` command-prefix stripping, `null` → `{}` arg normalization, line-range `edit_file` (`startLine`/`endLine`), and nearest-line target-miss hints.
- **Model profile readiness metadata:** exposed `recommendedContextBytes` and `freeModelOptimized` on `ModelHarnessProfile`.

## What Improved in v0.9.5 (Linux & Windows)

- **OS-level command sandboxing:** Linux `bwrap` (`--unshare-net` when `allow_network` is disabled), macOS `sandbox-exec` Seatbelt profiles, Windows Job Object policy metadata, plus `harness_sandbox_status` and `harness_sandbox_preview`.
- **Worktree subagent isolation:** LLM-callable `spawn_subagent` tool plus `engine_subagent_worktree_start`, `batch`, `list` (with dirty-file counts), `diff`, `merge` (`ox/*` branches with conflict abort), and `cleanup`.
- **Code intelligence:** pure-Rust BM25 ranked codebase search (`search_text` `mode: "semantic"` / `engine_code_search_ranked`) and multi-language symbol indexer (`symbolsOnly: true`, `read_file` `outlineOnly: true`, `engine_code_symbols`).
- **Edit & recovery safety:** live stale-read external-modification guard, `dryRun: true` on `edit_file` and `apply_patch`, unique trailing-whitespace-tolerant fuzzy `edit_file`, `checkpoint_prune` + `checkpoint_restore_preview`, and `git_status_diff` `show` mode + file-scoped `path` filter.
- **Model-tuned harness & providers:** `ModelHarnessProfile` (`Claude` / `OpenAiCodex` / `Gemini` / `OpenWeight`) injected into live runs with per-model turn tool-cap guidance, cross-provider JSON tool-arg auto-repair, live provider error hints (HTTP 401/402/404/429/503/529), subscription model discovery, and real per-model pricing.
- **Full runtime & memory UX:** SQLite session CRUD/search/export/stats, FTS5 memory CRUD/browser, `engine_doctor_report`, `engine_repo_git_summary`, warm MCP pool status/evict, background process drawer, and `Runtime & Safety` controls in `KovaStatusPanel`.

## What Improved in v0.9.4 (Linux & Windows)

- **Codex-style Interactive Chat & Plan Mode:** mid-run steering (`engine_run_steer`), interactive `ask_user` Q&A cards (`engine_run_answer`), read-only `Plan` permission mode, and `/plan`, `/bypass`, `/ask`, `/diff` slash commands.
- **Pure-Rust `start_preview` & Live SSE Reasoning:** zero-Python in-process static preview server that auto-opens the user's browser, live SSE reasoning/tool-stream progress in `Plan and activity`, and loose Markdown ordered-list fix.
- **Provider & Session Reliability:** stopped free models (`:free`, `/free`, `kilo-auto/free`) from silently falling back to paid providers, updated Gemini default to `gemini-3.5-flash-lite`, prevented `HTTP 402` from tripping circuit breakers, allowed all Kilo Gateway free models anonymously, and stopped new chats from hijacking older sessions with the same title.
- **Release CI Speedup:** added npm cache, shared `rust-cache` key, and prebuilt `cargo-tauri` via `taiki-e/install-action@v2`.

## What Improved in v0.9.3 (Linux & Windows)

- **Release & Windows Fixes (#304, #305):** bumped app version to `0.9.3` across all manifests/docs, added CI tag-vs-version guard in `.github/workflows/release.yml`, and wrapped remaining Windows subprocess spawns with `no_window`.
- **Phases 1–5 Architecture Upgrade:** Anthropic prompt caching & cache telemetry, transient retries + auto-compaction, ChaCha20-Poly1305 AEAD secret vault & tool/audit scrubbing, SHA-256 hash-chained audit log + evidence pack export, editable intent contract guardrails, opt-in Linux `bwrap` sandbox, and crash-resumable runs UI.
- **Coding Experience & Performance:** Tauri push streaming (`engine-run-update`) + memoized `MarkdownOutput`, real shell `run_command` with safety blocklist, inline unified diffs in `edit_file`/`write_file` tool steps, and Code-mode-only working-directory enforcement.

## What Improved in v0.9.1 (Linux & Windows)

- **Always-Full Tool Engine & Reliability:** every turn mounts full tool access (`web_search`, `web_fetch`, browser, git, repo tools); `max_tokens` raised to `32768` for reasoning models and large `write_file` calls; safe JSON repair fallback for malformed tool arguments.
- **Native Instruction & Skill Loading:** auto-discovers `SKILL.md` with progressive disclosure (`@skill:<id>` or word match), auto-loads global `~/.kova/{SOUL,USER,MEMORY,TOOLS}.md` and repo `{KOVA,AGENTS,CLAUDE,GEMINI}.md` (symlink-safe, untrusted-data framed), and injects `Environment:` (`Working directory`, `Platform`, `Current UTC time`).
- **Built-in Browser, Persistence & CPU:** wired `kova-browser` to agent browser tools, persisted last model & last selected folder across restarts, enforced `autoMemory`/`mcpBinding`/`pluginsSkills` capability toggles in Rust, removed Home snow/snowman & idle WebGL2 loop, reused active chat sessions on follow-ups, borderless/arrowless `Steps` label, and inline `t/s · tok` readout.

## What Improved from v0.8.15 → v0.9.0 (Numbers + Words)

```text
╔══════════════════════════════════════════════════════════════════════════════╗
║  KOVA AGENT / KOVA WORK v0.9.0 — Autonomous Engine, Browser & Ecosystem     ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  • TESTS & RELIABILITY: 167 → 252 Rust tests (+85), 193 → 295 UI tests      ║
║    (+102), +9 Chromium extension unit tests. Strict clippy 0 warnings.       ║
║                                                                              ║
║  • NATIVE RUST ENGINE: 26 providers, SHA-256 event log & FTS5 memory         ║
║    Direct autonomous tool-calling loop in Rust with SSE streaming, 3-tier    ║
║    Lean tool routing (0 tools chat / 4 coding / 19+ full), dynamic MCP       ║
║    mounting, LSP diagnostics, auto-learning memory, and loopback daemon      ║
║    on 127.0.0.1:48129.                                                       ║
║                                                                              ║
║  • CHROMIUM COMPANION v0.2.0: Side Panel & live browser bridge               ║
║    Docked MV3 Side Panel with streaming responses, Live control toggle,      ║
║    session-memory-only bearer auth, and browser_tabs / browser_snapshot /    ║
║    approval-gated browser_action tools over authenticated loopback (48129).  ║
║                                                                              ║
║  • 43 BRANDED CONNECTORS + ANYTHINGMCP GATEWAY + LIVE MCP REGISTRY           ║
║    Offline inline SVG brand marks, live registry.modelcontextprotocol.io     ║
║    search, and AnythingMCP Cloud & local Docker loopback gateway cards       ║
║    (1,018+ external connectors with zero bundled AGPL code).                 ║
║                                                                              ║
║  • KOVA WORK DESKTOP EXPERIENCE: flat Bento UI, Kits & embedded Browser      ║
║    Full-screen borderless Markdown output, interactive kova-ui cards, Kits   ║
║    Canvas diff, embedded Tauri child webview Browser, resizable drawer       ║
║    clamped to min(52vw, 720px), SQLite session recovery, feather splash,     ║
║    and toggleable low-CPU Home snow with interactive snowman.                ║
║                                                                              ║
║  • RESILIENCE & UX FIXES: smarter breakers, / & @ commands, search brake     ║
║    Config/auth errors (missing keys, HTTP 400/401/403/404) and max-turns     ║
║    never trip provider breakers; inline Reset breaker & retry; immediate /   ║
║    commands & caret-aware @ mentions; web_search HTTP status check + loop    ║
║    brake; right-aligned model picker; clean user bubbles.                    ║
╚══════════════════════════════════════════════════════════════════════════════╝
```

### Numbers Summary (`v0.8.15` → `v0.9.0`)

| Metric | v0.8.15 | v0.9.0 | What Improved |
| --- | ---: | ---: | --- |
| Rust unit tests (lib + `ox-ctx`) | 167 (`164 + 3`) | **252 (`249 + 3`)** | **+85 tests** covering engine loops, SSRF, prompt-injection delimiters, breaker locking, relay/daemon/webhooks/MCP |
| Frontend tests (`node --test`) | 193 | **295** | **+102 tests** covering RouterConfig schema, polling races, anchored hints, sessionTurns caps & connectors |
| Extension unit tests (`node --test`) | 0 | **9** | Backoff progression, strict loopback URL, query redaction, delimiters & `dom_action` `ok` propagation |
| Curated MCP connectors | — | **43 + Live Registry** | Offline SVG brand logos, live MCP Registry search, AnythingMCP Cloud & Local gateways |
| Chromium MV3 extension | — | **v0.2.0** | Side Panel + live loopback bridge (`127.0.0.1:48129`) + 3 AI browser tools |
| Native release installers | 6 assets | **Building via CI** | Linux (`.AppImage`/`.deb`/`.rpm`), Windows (`.exe`/`.msi`), macOS (`.dmg`) published on tag `v0.9.0` |

### Highlights
- **Engine & Daemon (`src-tauri/`):** autonomous Rust tool-calling loop across 26 built-in providers (`agent_engine.rs`), SHA-256 hash-chained event logs + SQLite FTS5 memory (`agent_store.rs`), 3-tier Lean tool routing wired to **Settings → Capabilities → Tool access**, file tools (`read`/`write`/`edit`/`move`/`delete`/`create_dir`), `web_search` + SSRF-safe `web_fetch` (with honest HTTP status handling and 2-failure loop brake), function-level code graph (`context::ox_function_edges`, PR `#259`), embedded native Browser child webview (`browser.rs`), loopback HTTP daemon on `127.0.0.1:48129` (`daemon.rs`), and authenticated extension bridge (`GET /v1/extension/poll`, `POST /v1/extension/result`).
- **Chromium Companion (`browser-extension/`):** MV3 v0.2.0 Side Panel (`sidepanel.html`), quick chips (`Summarize`, `Extract table`, `Find issues`), `Live control` toggle, memory-only bearer token (`chrome.storage.session`), loopback-only validation, and camelCase `POST /v1/runs`.
- **UI & Connectors (`frontend-upgrade/`):** flat matte Bento **KOVA WORK** interface, borderless Markdown output, `KovaThinking` beacon, `KovaUiCard` interactive widgets, Kits `Preview | Edit | Diff` Canvas, persistent chat turns with SQLite recovery, custom system prompt & `.md` import, simplified account menu (**Settings**, **Profile**, **Help**, **Contact us**), **43** branded MCP connectors + **Live Registry** + **AnythingMCP Cloud / Local** gateway cards, right-aligned model picker, instant `/` slash commands, and caret-aware `@` mentions with clean chat bubbles.
- **Reliability & Security:** config/auth errors (`Missing Vault API key`, HTTP `400`/`401`/`403`/`404`) and `reached max turns` no longer trip provider circuit breakers; inline **Reset breaker & retry** and **Open Settings** actions; `frame-src 'none'` and `capabilities/default.json` limited to `["main"]`; zero bundled AGPL code.

## v0.9.0 (v2 hotfix) — Wave 1 Reliability & Security Hardening
- **Engine & Governor (`agent_engine.rs`, `governor.rs`):** hard loop/thrashing/edit-oscillation brakes across Gemini/Anthropic/OpenAI (`3` identical calls, `3` consecutive tool failures, `A→B→A` file-hash oscillation, `16` tool calls/turn cap, per-tool cancel check); cumulative `250k` token cap + fail-closed `budgets.json` + `256 KB` message compaction; killable active `Child` on cancel + wall-clock timeouts + streaming caps; `BREAKER_FILE_LOCK` + canonical lowercase IDs + single-probe `HalfOpen` lease; fixed false-success `run_command`/`lsp_diagnostics`/`git_status_diff` auto-learning; SSRF hardening (`to_ipv4_mapped`, NAT64, 6to4, `0.0.0.0/8`, ports `80`/`443`, `--max-redirs 0`, `--resolve` IP pinning, HTTP `202` soft-block rejection, sandboxed `renderJs`, UTF-8 `parse_ddg_results` fix); `<untrusted_external_data>` delimiters + post-untrusted approval gating on `memory_save` and `browser_action`.
- **Loopback Services & MCP (`agent_exec.rs`, `relay.rs`, `daemon.rs`, `webhooks.rs`, `extensions.rs`):** `should_trip_direct_breaker` + SSE error / empty-200 rejection + curl connect/stall timeouts + bounded thread joins in `agent_exec.rs`; `Host`/`Origin` DNS-rebinding defense + empty-token fail-closed + `Transfer-Encoding` rejection + `MAX_HEADERS` + per-IP rate limits + 64 KB webhook cap + bounded `8`-worker pools in `relay.rs`/`daemon.rs`/`webhooks.rs`; `ExtBridge` TTL + `Condvar` wakeup + `Bypass` rejection on daemon; `result.isError`, `--proto-redir =https`, capped stdio/HTTPS MCP reads, and registry sanitization in `extensions.rs`.
- **UI & Extension (`frontend-upgrade/`, `browser-extension/`):** fixed Governor Smart Model Router array schema & `{ config }` write; atomic `activeRun` + `startSeqRef` + recursive `setTimeout` polling + unmount/switch cancel + `/clear` fix + Vault/Models `Open Settings` routing; write-time `toolCalls` cap & `'running'→'error'` persistence + orphan pruning; anchored `stripContextHints` + re-expanding `expandAtMentions` + model-search arrow keys + UTF-8 prompt limit + RelayChat trust-state reset & live merge; MV3 extension exponential backoff + `chrome.alarms` + `AbortSignal.timeout` + `liveControl: false` default + `dom_action` `ok` propagation + password-fill block + query redaction + `<untrusted_browser_data>` framing.

## Verification
- Rust unit tests: `cargo test --manifest-path src-tauri/Cargo.toml -- --quiet` → **249 passed** (lib) + **`ox-ctx` 3/3** (**252/252**).
- Clippy: `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings` → **0 warnings**.
- Frontend unit tests: `npm --prefix frontend-upgrade test` → **295/295 passed**.
- Extension unit tests: `node --test browser-extension/extension.test.mjs` → **9/9 passed**.
- Frontend production build: `npm --prefix frontend-upgrade run build` → **passed (`616` modules, `dist/index.html` intact)**.
- Native binary build: `cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` → **passed**.
- Release links: `npm run check:links` consistent at **v0.9.0**.
