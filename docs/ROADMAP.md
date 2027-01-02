# KOVA WORK — Master Engineering Roadmap

> Built for a 4-person **AI-velocity team** (`@Ahnaf-Code55`, `@TRahman2414`, `@rahat010122`, `@hsaif2208-a11y`).  
> Every item has clear ownership, measurable impact, and zero fluff.

---

## Live Baseline (`v0.10.4` shipped)
- Pure **Rust / Tauri v2** + **React 18 / TypeScript / Vite 7** (`0` legacy Electron, `0` npm vulnerabilities)
- **Layer 2 Smart Model Router** (`router.rs`), **PageRank Repo Map** (`context.rs`), **A2A Agent Cards** (`harness.rs`), **SQLite Relay** (`relay.db`), **OS Keychain Vault** (`secrets.rs`), **Runaway Loop Detector** (`usage.rs`), **Self-Healing Retry Planner** (`runner.rs`), **SSE Backpressure Telemetry** (`events.rs`)
- **6 native installers live** (Linux `.AppImage`/`.deb`/`.rpm`, Windows `.exe`/`.msi`, macOS `.dmg`)
- **Wiki + Project Board #2 + `CONTRIBUTORS.md`** live

---

## Completed / Shipped (`v0.10.x`)

### Engine, Context & Safety
- [x] **Multi-model harness & protocol parity** — OpenAI `/v1/responses`, Anthropic/Gemini reasoning round-tripping, Gemini JSON Schema sanitization, 5-tier fuzzy `edit_file`, semantic compaction, mid-run cross-protocol failover
- [x] **Persistent LSP diagnostics** — warm JSON-RPC 2.0 clients, post-edit diagnostics, 15-minute idle TTL eviction, custom `lsp` server config, `document_symbols` action (`lsp_diag.rs`, `project_config.rs`)
- [x] **OS-level command sandboxing** — `bwrap` on Linux, Seatbelt on macOS, Windows policy metadata (`governor.rs`)
- [x] **Prompt-cache hit ratio telemetry** — cache token accounting, cache-hit %, and `kova stats` analytics (`usage.rs`, `evals/run_kova_eval.py`)
- [x] **SQLite FTS5 event search, chat-only memory guard, live compaction events, and git file rewind** (`agent_store.rs`, `agent_engine.rs`, `checkpoint.rs`)
- [x] **Token/cost flamegraph & runaway-loop guard UI** (`costFlamegraph.ts`, `usage.rs`, `Governor.tsx`)

### Agents, Worktrees & Automation
- [x] **SQLite job worker queue** — priority claim, bounded retries, cancel, scheduler/webhook/issue enqueue (`job_queue.rs`, `job_worker.rs`)
- [x] **Worktree-isolated subagents** — concurrent/background spawns, status polling, safe merge-back with dirty-tree refusal and conflict abort, cancel-on-exit (`subagent_exec.rs`, `agent_engine.rs`)
- [x] **Nested instructions, custom agent personas, and project JSON config** — `instruction_files.rs`, `project_config.rs`, persona tool/model/permission enforcement
- [x] **Live messaging gateways** — allowlisted Telegram/Discord/Slack/WhatsApp routing, HTTP webhook transport, Telegram long-polling, protocol signature hardening (`messaging_gateway.rs`, `webhooks.rs`)
- [x] **Live MCP invalidation & reconnect** — `tools/resources/prompts` `list_changed` cache invalidation + events, HTTP 404 session re-init, stdio broken-pipe reconnect, process-tree teardown (`extensions.rs`)
- [x] **Hooks, skills, custom slash commands, and opt-in post-task distillation** (`pipeline.rs`, `extensions.rs`, `post_task.rs`)

### Platform, CLI & UI
- [x] **Headless `kova` CLI** — `run` with session resume, agent/effort/max-turns/output flags, `sessions`, `doctor`, `skill`, `mcp`, `bug-report`, `login`, `stats`, and ACP server (`cli.rs`, `oauth.rs`, `kova_acp.rs`)
- [x] **Editor & distribution** — VS Code extension, official GitHub Action, 1-line installers, Homebrew formula, signed auto-updater
- [x] **Workspace UI** — Swarm Graph, Live Dashboard, Activity Center, Command Palette v2, Workspace Bundle import/export, First-Run Wizard, Jobs/Governor screens, session export, virtualization helpers
- [x] **Release engineering** — `RELEASE.md`, `RELEASE-PLAYBOOK.md`, `RELEASE-CHECKLIST.md`, `RELEASE-SIGNING.md`, reproducible CI checks, evidence policy

---

## Milestone 1 — Continuous Hardening (post-`v0.10.4`)
### Cross-cutting Audits
- [ ] **#111** Cross-workspace data leak audit across every IPC command & UI screen *(all 4)*
- [ ] **#112** Offline & backend-unavailable graceful degradation audit (zero stuck spinners) *(all 4)*
- [ ] **#114** Large-payload stress test (500+ messages, 200+ reflections, 100+ evals) *(all 4)*
- [ ] Close out remaining PR review polish, confirmation UX, and safe `localStorage` guards

---

## Milestone 2 — `v0.12.0`: Search, Performance & Polish
### Engine & UX
- [ ] **Semantic embedding / hybrid BM25+vector reflection search** — upgrade reflection recall beyond token overlap in `governor.rs`
- [ ] **Dynamic provider latency & error-rate scoring** — auto-prefer the fastest healthy route inside the same `ModelTier` in `router.rs`
- [ ] **Virtualize long lists end-to-end** (Relay chat, Audit log, Live SSE stream, Job queue) for 60 FPS with 10,000+ rows
- [ ] **Unmount inactive screens + lazy-load heavy views** — trim idle Tauri RAM target below **~55 MB**
- [ ] **Full prepared-statement reuse audit** across `db.rs`, `relay.rs`, `usage.rs`, `jobs.db`

---

## Milestone 3 — `v1.0.0`: Public Flagship Launch
### Security & Federation
- [ ] **#102 Zero-Trust Shared Office Relay Federation (E2E Encrypted)** — cross-laptop encrypted rooms, safety-number verification, replay-nonce rejection, rate limiting, zero plaintext on relay
- [ ] **Automated secret scanning gate in CI** (reject commits containing keys/tokens/canaries)
- [ ] **Full KOVA WORK v1.0 design system** — unified monochrome brand identity, refined typography, micro-motion (`prefers-reduced-motion`), WCAG AA contrast
- [ ] **Interactive public docs site** (auto-published from Wiki / `docs/`)

### Launch Gate
- [ ] **#103 Break-the-App Adversarial Bug Bash** — zero open `P0`/`P1` bugs; all 4 teammates sign **`GO`** on Linux, Windows & macOS
- [ ] **Benchmark report** — publish real measured **tokens saved**, **cost/task**, **cache hit %**, and **self-healing pass-rate lift** across Claude, Codex, Gemini, DeepSeek & OpenCode

---

## Milestone 4 — `v1.5.0`: Next-Gen Horizon (Post-1.0)
- [ ] **Optional pure-Rust native client (`kova-native/` using `iced` or `gpui`)** — ~20–35 MB RAM, instant startup, 120 FPS UI reusing the exact same `src-tauri/` Rust core
- [ ] **Multi-repo workspace mesh** — coordinate agent swarms editing 2–5 linked repositories (API + Web + CLI) atomically
- [ ] **Plugin / extension SDK for custom skills & tools** — install signed community `skills/` + MCP packs directly from inside KOVA WORK
- [ ] **Continuous nightly eval farm** — automated benchmark runs comparing new model releases every week and updating default `router.json` tiers automatically
- [ ] **Team shared reflection hub (opt-in)** — sync anonymized engineering lessons across teammates so one person's bug fix teaches everyone's agents
- [ ] **Voice & ambient status mode** — hands-free task dispatch + crisp audio cues when a long swarm finishes or needs approval
- [ ] **Formal spec experiment (Rattle-inspired contracts)** — document strict pre/postconditions for security-critical Rust parsers (`relay`, `events`, `checkpoint`, `audit`)

---

## Release Note Standard (`v0.10.4+`)
Every release MUST show **numbers AND words together**:
- Exact measured numbers (tests passed, clippy warnings, npm vulnerabilities, build/latency/size deltas, live installer checks)
- Real-world impact summary (clearly distinguishing measured benchmarks from workflow estimates)
