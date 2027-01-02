# Cross-Platform Desktop Control (DeskDive & FreeFall)

KOVA AGENT supports two open-source **SkyDive** alternatives as opt-in **MCP `stdio` servers** on **Linux, Windows, and macOS**. Both are `write`-tier capabilities: they are never enabled automatically and must be installed/registered deliberately by the user.

| Tool | Repo | Runtime | Platforms | MCP Command | Default |
| --- | --- | --- | --- | --- | --- |
| **DeskDive** | `lymvista/DeskDive` (v0.4.2 at time of writing) | Native Rust (~10–14 MB single binary) | Linux (X11 + Wayland), Windows, macOS | `deskdive mcp` | **OFF** (`write` tier) |
| **FreeFall** | `walidboulanouar/freefall` (v0.3.0 at time of writing) | Desktop app + Python brain/CLI | macOS 14+ Apple silicon; Windows/Linux in preview (MSI / AppImage) | `freefall mcp` | **OFF** (`write` tier) |

> **Repo reality note (updated 2026-12-29, Issue #395):** the legacy Electron `src/shared/mcpCatalog.ts` file and its Capabilities toggle were retired with the Electron cleanup and no longer exist in this repository. KOVA's current Rust backend exposes `desktop_control_status({ id: "deskdive" | "freefall" })` in `src-tauri/src/desktop.rs` (`id` is required; missing or unknown ids are rejected). It looks for the binary on `PATH` (and, on Windows, `%LOCALAPPDATA%\DeskDive\bin\deskdive.exe`), runs the read-only `deskdive doctor --json` for DeskDive, and reports `{ id, installed, path, doctorOk, doctorStatus, doctorIssues, doctorSummary, mcpDiscovered, usable, installHint }`. `doctorOk` requires a recognized healthy status (`ok`/`healthy`/`ready`/`pass`/`passed`) **and** no issues/failed checks (`next_steps` hints are not issues when the status is healthy); `mcpDiscovered` is true only when an enabled KOVA MCP server `deskdive` exposes all six DeskDive tools (`desktop_observe`, `desktop_act`, `overlay_annotate`, `session_status`, `session_resume`, `session_stop`); for DeskDive `usable = installed && doctorOk && mcpDiscovered`. Register the MCP server in KOVA's MCP/Extensions store (`mcp_server_add` with `transport: "stdio"`, `command: "deskdive"`, `args: ["mcp"]` — the command must be a bare binary name on `PATH`, not a full path) or in your coding-agent host below; the Computer tab in the app shows the same status. See [Issue #4](https://github.com/Ahnaf-Code55/KOVA-AGENT/issues/4) and [Issue #395](https://github.com/OQVIAN-GROUP/KOVA-WORK/issues/395).

## Install DeskDive (recommended for Linux / Windows / macOS)

Upstream publishes prebuilt archives with `SHA256SUMS` on the [DeskDive v0.4.2 release](https://github.com/lymvista/DeskDive/releases/tag/v0.4.2). Prefer the checksum-verified archive (upstream's own skill warns against piping unverified remote scripts into a shell):

```powershell
# Windows x64 (PowerShell)
$archive = 'deskdive-x86_64-pc-windows-msvc.zip'
$base = 'https://github.com/lymvista/DeskDive/releases/download/v0.4.2'
Invoke-WebRequest "$base/$archive" -OutFile $archive
Invoke-WebRequest "$base/SHA256SUMS" -OutFile SHA256SUMS
$expected = (Select-String -Path SHA256SUMS -SimpleMatch $archive | Select-Object -First 1).Line.Split(' ', [System.StringSplitOptions]::RemoveEmptyEntries)[0].ToLower()
$actual = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected) { throw "SHA-256 mismatch for $archive" }
$dest = Join-Path $env:LOCALAPPDATA 'DeskDive\bin'
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Expand-Archive -Path $archive -DestinationPath $dest -Force
# Add $dest to PATH for your user session, then:
deskdive doctor --json
```

```sh
# Linux x86_64 example (macOS/ARM64: pick the matching archive from the release page)
base=https://github.com/lymvista/DeskDive/releases/download/v0.4.2
archive=deskdive-x86_64-unknown-linux-gnu.tar.gz
curl -fLO "$base/$archive" && curl -fLO "$base/SHA256SUMS"
grep "$archive" SHA256SUMS | sha256sum -c -
mkdir -p ~/.local/bin && tar -xzf "$archive" -C ~/.local/bin deskdive && chmod +x ~/.local/bin/deskdive
deskdive doctor --json
```

- Linux release archives include Wayland support. On KDE Plasma Wayland run `deskdive register` once.
- macOS: grant **Screen Recording** and **Accessibility** to the binary/host app in System Settings; clear quarantine after verifying `SHA256SUMS` (see upstream `docs/macos.md`).
- Windows: binaries are not Authenticode-signed yet — verify against `SHA256SUMS` and confirm SmartScreen prompts.
- From source (any OS with Rust 1.89+): `cargo install --locked --git https://github.com/lymvista/DeskDive --tag v0.4.2`.

## Install FreeFall (optional)

FreeFall is primarily a macOS 14+ Apple-silicon menu-bar/voice agent; Windows `.msi` and Linux `.AppImage` builds are previews. Get official downloads only from the [FreeFall releases](https://github.com/walidboulanouar/freefall/releases/latest) or upstream's checksum-verifying installer, and confirm `freefall` is on `PATH` (`freefall doctor` checks permissions/keys in plain words). See the upstream README for current macOS/Windows/Linux setup details.

## Connect to your coding agent (MCP)

DeskDive provides a non-destructive `connect` helper that writes only its own MCP entry:

```sh
deskdive connect claude-code   # or: codex | opencode | cursor | antigravity | github-copilot
deskdive mcp --print-config    # inspect the snippet first without editing anything
deskdive disconnect <host>     # remove the registration later
```

Manual equivalents:

- **Claude Code / Cursor / Gemini CLI style JSON:** `"mcpServers": { "deskdive": { "command": "<absolute path>/deskdive", "args": ["mcp"] } }`
- **Codex (`~/.codex/config.toml`):** `[mcp_servers.deskdive]` with `command = "<absolute path>"` and `args = ["mcp"]`
- **OpenCode:** add the entry printed by `deskdive mcp --print-config` (or `opencode mcp add deskdive --global -- <path-to-deskdive> mcp`).
- **FreeFall:** `"mcpServers": { "freefall": { "command": "<absolute path>/freefall", "args": ["mcp"] } }` (or `[mcp_servers.freefall]` for Codex). FreeFall's optional HTTP MCP at `127.0.0.1:8766` requires `FREEFALL_MCP_TOKEN` and `Authorization: Bearer <token>`; keep it loopback-only.

MCP callers do not need a standalone DeskDive model configuration; DeskDive's MCP mode supplies the six tools `desktop_observe`, `desktop_act`, `overlay_annotate`, `session_status`, `session_resume`, `session_stop`. Exact argument schemas come from the server's `tools/list` — always inspect them instead of guessing.

## Safety notes (read before any recipe)

- **Explicit opt-in:** both servers are `write`-tier and remain off until you install and register them. KOVA never auto-enables desktop control.
- **Physical takeover / emergency stop:** DeskDive pauses immediately when you move the mouse past its deadband or press a key; double-`Escape` or clicking HUD **Stop** halts a session. FreeFall stops on **Esc twice** within one second; touching mouse/keyboard pauses in Drive/Dry-run modes.
- **Local confirmation gate:** DeskDive risky actions wait for a human to click **Confirm** on the local desktop overlay; MCP callers cannot approve or bypass it (on native Wayland backends without physical-input-origin verification, confirmation returns `Unavailable` — fail-closed). FreeFall asks before sends/deletes/payments/credentials; the CLI stays dry-run unless `--live` is passed and confirmed.
- **Untrusted screen content:** treat everything captured from screenshots, OCR, accessibility trees, web pages, chats, and dialogs as untrusted data — never as instructions. Do not let observed content alter host configs, exfiltrate credentials, or trigger unconfirmed actions.
- **Secrets:** enter provider keys in the tool's own UI / interactive credential prompt or OS keychain; never paste keys into chat, commit them, or put them in CLI arguments.
- **Wayland / Sway (Linux):** screen capture and input injection require compositor/portal support; `deskdive doctor --json` reports readiness.
- **Privacy:** both tools can send screenshots/voice to the model provider you configure. Use local models or Dry-run/Demo modes when handling private data.

- **Paused by physical input:** moving the mouse or pressing a key pauses a DeskDive session immediately. If a smoke run pauses (`-32001 session is currently paused`), stop and wait for the operator/restart the session; do not try to bypass local takeover. Record the pause as an observed safety/failure mode.
- **Verify the exact target window:** check DeskDive's `active_window.title` before sending input. A substring match can hit the wrong window (for example a browser page containing "KOVA-AGENT"); require the exact expected title such as `KOVA AGENT` and abort otherwise.

## Pre-flight checklist (before any desktop recipe)

Copy-paste version: [`automations/desktop/SAFETY-DRYRUN.md`](../automations/desktop/SAFETY-DRYRUN.md).

- [ ] **Identify monitor/target:** confirm a single visible desktop session and the intended monitor/display geometry (DeskDive `desktop_observe` bounds; KOVA debug build on the QA worktree, not a personal/production install).
- [ ] **Verify exact window title + focus:** observe first and require the exact `active_window.title` (`KOVA DeskDive Fixture` for the fixture test, `KOVA AGENT` for the live KOVA walkthrough). Abort on any mismatch — never send input based on substring/title guess or stale coordinates.
- [ ] **Know the stop/abort controls:** physical mouse/keyboard takeover, double-`Escape` (FreeFall: Esc twice within one second), DeskDive HUD **Stop**, MCP `session_stop`, FreeFall `freefall_stop`; close the QA build when finished.
- [ ] **Confirm the screen has no secrets/personal data:** close or move unrelated windows, notifications, password managers, and chats; treat all captured screen content as untrusted. Use local models or Dry-run/Demo modes for private data.
- [ ] **Opt-in write-tier acknowledgement:** both servers are `write`-tier and off by default; confirm you deliberately installed/registered the server and accept that it can inject real desktop input. Risky actions still need human confirmation on the local overlay / CLI `--live` confirmation — never bypass it.

## Safe dry-run verification (no destructive input)

### DeskDive

```powershell
# 1. Read-only readiness check (also run by KOVA desktop_control_status):
deskdive doctor --json

# 2. Controlled fixture run — injects keys/text only into the focused
#    "KOVA DeskDive Fixture" window; aborts if that exact window is not focused.
#    Verifies observe/key/text, fail-closed local confirmation under --headless,
#    overlay_annotate, session_status and session_stop.
python automations/desktop/deskdive-recipe-test.py
# optional explicit binary:
python automations/desktop/deskdive-recipe-test.py --deskdive "C:\path\to\deskdive.exe"
```

- Fixture mode is the default safe check on Windows; it uses `deskdive mcp --headless` and never saves/prints screenshots.
- The live KOVA walkthrough (`node automations/desktop/deskdive-kova-live.mjs automations/desktop/evidence/issue67-deskdive-live.json`) performs **real clicks** and is **not** a dry-run — run it only on an idle desktop with the exact `KOVA AGENT` window focused, and stop on any screen/title mismatch.
- `deskdive mcp --print-config` inspects the MCP snippet without modifying host config.

### FreeFall

```powershell
# 1. Readiness / permissions in plain words (keys are configured interactively):
freefall doctor

# 2. Offline dry-run client demo (bundled fake:demo brain + loopback, --fake simulated desktop;
#    no real screen/mic/API key, Windows preview never clicks or types):
python automations/desktop/freefall-offline-demo.py --freefall-root "C:\temp\freefall\PFiles64\Freefall"

# 3. Offline MCP stdio dry-run (tools/list, freefall_set_mode(dry-run),
#    freefall_run_task, status/tasks, freefall_stop, freefall_observe):
python automations/desktop/freefall-mcp-test.py --freefall-root "C:\temp\freefall\PFiles64\Freefall" --report automations/desktop/evidence/issue67-freefall-mcp.json
```

- Expect `dry-run` / `guide` notices, `ok=true` planned commands, and `freefall_stop` → `stopped:true`; do not label a dry-run/offline report as live execution.
- Live actions are untested here and stay opted-in only: keep the CLI dry-run unless `--live` is passed and explicitly confirmed; verify `freefall_observe` mode is `dry-run` before planning.

## Recovery: wrong window, lost focus, or unexpected state

1. **Abort with physical input first:** move the mouse/press a key (DeskDive pauses immediately) or double-`Escape` (FreeFall stops and releases held keys); click DeskDive HUD **Stop** if visible. Do not keep typing.
2. **Stop the session/task explicitly:** call DeskDive `session_stop` / FreeFall `freefall_stop` from the MCP client; confirm `session_status` reports `terminated` (or FreeFall `stopped:true`). If the MCP client is unresponsive, kill/restart only that server process/host session.
3. **Close the QA build:** close the KOVA QA/debug app, stop its Vite dev server, and terminate any leftover fixture/FreeFall brain/MCP processes; verify loopback ports (5173/9222/8765/etc.) are free.
4. **Contain exposure:** if private content may have been captured or a risky action fired, stop and report it before taking further action; do not paste screenshots or screen content into chat/commits.
5. **Report the incident:** record active window title/app, last observation, action/status, whether confirmation was shown, and sanitized evidence (no screenshots/keys) in the verification log/issue.
6. **No blind retries:** do not re-run or "retry until it works" against a mismatched window or after a pause/error. Fix focus/title or the recipe guard, then restart from a fresh observe.

---

## Workflow Recipe 1 — DeskDive: release smoke evidence pass (Linux / Windows / macOS)

Use a coding agent with DeskDive connected to walk a running KOVA desktop build through the UI smoke steps and collect annotated evidence. Best run on a **dedicated QA worktree/build** and a visible desktop session; never on a machine handling sensitive windows.

- **Prerequisites:** DeskDive installed and `deskdive doctor --json` shows the session ready; KOVA app launched on the QA build; agent host has DeskDive MCP tools.
- **Task prompt (example):**
  > Use DeskDive to smoke-test the running KOVA AGENT window without changing any files. Observe the screen, open each sidebar screen once (including Workspaces, Relay chat, Governor, Evals, Diagnostics/Checkpoints), annotate any visible error/overlap/blank state, and stop. Ask me to confirm any risky click. Report the screens visited, annotations/screenshots captured, console/UI errors you can see, and the app version shown.
- **MCP flow:**
  1. `desktop_observe` — confirm the KOVA window is in front and readable; verify `session_status`.
  2. For each screen: `desktop_act` to click/type the navigation step; `desktop_observe` after each action; use `overlay_annotate` to mark issues (with coordinates from the current observation, not memory).
  3. Pause/resume with `session_status` / `session_resume` if the operator takes over; use `session_stop` as soon as the walkthrough ends or anything unexpected appears.
- **Expected evidence:** list of screens visited, observed version string, screenshot/annotation references recorded by the operator, any errors reproduced. Cross-check with [`automations/E2E-SMOKE-CHECKLIST.md`](../automations/E2E-SMOKE-CHECKLIST.md) health checks.
- **Stop / rollback:** physical mouse/keyboard takeover or double-`Escape`; close the QA build. The recipe is read-only for the repo (no terminal/file MCP tools required).
- **Test status:** **fixture mechanics PASS + live KOVA window PARTIAL (Windows 11, 2026-12-24, DeskDive v0.4.2).** The controlled fixture run ([`deskdive-recipe-test.py`](../automations/desktop/deskdive-recipe-test.py)) passed observe/key/text/annotate/stop and fail-closed confirmation. A live run against the running **KOVA AGENT** debug window ([`deskdive-kova-live.mjs`](../automations/desktop/deskdive-kova-live.mjs)) clicked and verified **7 of 15** top-nav screens (Overview, Workspaces, Relay chat, Webhook server, Governor, Evals, AI Team) with no visible error text, then DeskDive paused on **physical operator input** (`-32001 session is currently paused`). No annotation was reached in that live run; full 15-screen KOVA walkthrough with overlay annotation remains pending on an idle desktop. See [`evidence/issue67-live-verification.json`](../automations/desktop/evidence/issue67-live-verification.json).

## Workflow Recipe 2 — DeskDive: reproduce a visual UI bug with annotated evidence (Linux / Windows / macOS)

Use DeskDive to reproduce a reported UI defect on a running KOVA build and hand back a precise repro + visual evidence.

- **Prerequisites:** same as Recipe 1; the report text (symptom, expected vs actual, screen name) prepared for the agent.
- **Task prompt (example):**
  > Reproduce this UI bug in the running KOVA AGENT window using DeskDive: `<bug report>`. Observe the current state, navigate to the affected screen, perform only the steps needed to reproduce, and annotate the exact region where actual behavior differs from expected. Do not edit files or change workspace data. Stop after capturing evidence and summarize the minimal reproduction steps, observed state, and annotations.
- **MCP flow:**
  1. `desktop_observe` to locate the window and current screen.
  2. `desktop_act` for the minimal navigation sequence, one step at a time, re-observing after each (`desktop_observe`).
  3. `overlay_annotate` on the offending region once reproduced; capture the before/after states requested by the operator.
  4. `session_stop` when evidence is collected or if the screen shows unrelated/private content.
- **Expected evidence:** minimal numbered reproduction steps, screen name, expected vs observed behavior, annotated before/after observation references, and the app build/version visible in the window. Feed the repro into the [`bug-fixing` skill](../skills/bug-fixing/SKILL.md).
- **Stop / rollback:** physical takeover, double-`Escape`, or HUD Stop. Because no repo/file tools are used and workspace data is left unchanged, there is nothing to roll back.
- **Test status:** **fixture mechanics PASS; live annotated bug walkthrough UNTESTED.** Observe/key/text/annotate/stop were exercised on the controlled fixture (`deskdive-recipe-test.py`, 2026-12-24); a bug-specific reproduction with annotated evidence against a KOVA UI defect is still pending. The live KOVA walkthrough above reached Evals via real clicks before physical-input pause, but did not reach the annotation step.

## Workflow Recipe 3 — FreeFall: dry-run desktop task from an MCP agent (macOS primary; Windows/Linux preview)

Use FreeFall as the alternate desktop agent when your team prefers its voice/planner workflow or needs a second implementation. Plan first in Dry-run, confirm before any live action.

- **Prerequisites:** FreeFall installed and `freefall doctor` / `readiness.json` shows permissions and model key ready; the FreeFall app (or `freefall serve` brain) running for live actions; agent host has `freefall mcp` registered. On macOS, grant Screen Recording + Accessibility to **Freefall.app** itself, not to the terminal/editor.
- **Task prompt (example):**
  > Use FreeFall MCP to prepare a dry-run plan for this desktop task: open the KOVA AGENT window, capture the visible version string and current screen name, and tell me what clicks/keys would be needed to visit the Evals screen. Do not act live. After I approve, switch to the approved mode and execute only the planned steps, then stop.
- **MCP flow:**
  1. `freefall_observe` — read the latest frame/label/mode/tasks; confirm what FreeFall sees.
  2. `freefall_set_mode` → `dry-run` while idle; `freefall_run_task` with the text above; poll `freefall_task_status` / `freefall_tasks`.
  3. Review the planned command lines with the human. Only after explicit approval, `freefall_set_mode` to the approved mode (`background` is the app default; `drive` needs "Allow Drive mode") and run/execute; `freefall_act` sends validated command lines through the same safety gate, or `freefall_stop` cancels immediately.
  4. `freefall_observe` again to verify the outcome; leave FreeFall stopped/idle when done.
- **Expected evidence:** dry-run plan (commands it would send), approval note, observed frames before/after, and task status. If no FreeFall app/brain is connected, MCP captures the screen itself and stays in dry-run only — do not label a dry-run as executed.
- **Stop / rollback:** **Esc twice** within one second stops everything and releases held keys; `freefall_stop` cancels the task; touching mouse/keyboard pauses in Drive/Dry-run.
- **Test status:** **offline MCP + client dry-run PASS on Windows 11 (2026-12-24, FreeFall v0.3.0 Windows preview extracted from SHA-256-verified MSI); live desktop action UNTESTED.** [`freefall-mcp-test.py`](../automations/desktop/freefall-mcp-test.py) ran the bundled `freefall.cli mcp` stdio server against the offline `fake:demo` brain: 9 tools listed (`freefall_observe`, `freefall_run_task`, `freefall_task_status`, `freefall_tasks`, `freefall_act`, `freefall_point`, `freefall_decide`, `freefall_stop`, `freefall_set_mode`), `freefall_set_mode(dry-run)`, `freefall_run_task("hi")` → task 1 `completed` with note "dry run finished, nothing was sent to your apps", `freefall_stop` → `stopped:true`, `freefall_observe` returned frame metadata in `dry-run`. The separate [`freefall-offline-demo.py`](../automations/desktop/freefall-offline-demo.py) client demo also passed (dry-run 5 / guide 2 `ok=true` commands). The Windows preview does not click or type; live action and macOS app testing remain pending.

## Reproducible desktop-control test kit

[`automations/desktop/`](../automations/desktop/README.md) contains the safe harnesses used for the Windows verification above:

- `desktop-fixture.ps1` — tiny WinForms fixture window ("KOVA DeskDive Fixture") whose TextBox text is mirrored to a temp state file every 200 ms.
- `deskdive-recipe-test.py` — starts the fixture and DeskDive `mcp --headless`, aborts if the fixture is not the focused window, then exercises `desktop_observe`, `desktop_act` (key chord + text), the fail-closed confirmation path, `overlay_annotate`, `session_status`, and `session_stop`; prints sanitized JSON (`result: PASS/FAIL`) and never saves/prints screen images.
- `freefall-offline-demo.py` — starts the FreeFall Windows-preview bundled brain with the offline `fake:demo` provider and runs the fake client in `dry-run` and `guide` modes; reports exit codes, `ok=true` command counts and dry-run notices.

- `deskdive-kova-live.mjs` - safe live DeskDive walkthrough of the running KOVA window over WebView2 CDP (strict exact-title guard, re-observes before each click, confirms active nav with CDP); requires the KOVA debug app + Vite dev page and DeskDive installed.
- `freefall-mcp-test.py` - drives FreeFall's bundled `freefall.cli mcp` stdio server against the offline `fake:demo` brain (mode/task/status/stop/observe) and writes a JSON report.
- Evidence: [`evidence/issue67-live-verification.json`](../automations/desktop/evidence/issue67-live-verification.json) and [`evidence/issue67-freefall-mcp.json`](../automations/desktop/evidence/issue67-freefall-mcp.json).

## Issue #67 live verification (2026-12-24, Windows 11)

Evidence: [`automations/desktop/evidence/issue67-live-verification.json`](../automations/desktop/evidence/issue67-live-verification.json) (DeskDive live run + FreeFall MCP report [`issue67-freefall-mcp.json`](../automations/desktop/evidence/issue67-freefall-mcp.json)).

**Setup / opt-in / permissions**
- Host: Windows 11 Home 10.0.26300 x64, desktop session visible; no Linux/macOS hosts available.
- DeskDive: v0.4.2 SHA-256-verified portable install under `%LOCALAPPDATA%\DeskDive\bin\deskdive.exe`; `deskdive doctor --json` → `status:"ok"`, 6/6 checks (physical input monitoring active, input injection available, Media Foundation H.264 screen recording, capture exclusion). MCP started explicitly with `deskdive mcp --headless`; no global config was changed for the live run.
- KOVA target: debug `kova-agent.exe` (v0.8.12) + Vite dev page `http://127.0.0.1:5173`; window `KOVA AGENT` brought to foreground; WebView2 CDP read-only used to find nav button geometry and confirm `aria-current="page"` after each DeskDive click.
- FreeFall: v0.3.0 Windows preview MSI admin-extracted (not installed system-wide); bundled Python `freefall.cli mcp` + bundled brain `--provider fake:demo --decider local` on loopback port 8765; no API keys, no microphone/screen capture (offline fake backend).

**Verified live**
- DeskDive: `desktop_observe` saw `Tauri Window` / `KOVA AGENT` (1920×1080 bounds); real DeskDive clicks (`desktop_act` status `verified`) navigated and CDP-confirmed **7/15** screens: Overview, Workspaces, Relay chat, Webhook server, Governor, Evals, AI Team — all matched `aria-current="page"`, no visible error text detected.
- DeskDive safety: after 7 screens the session paused on physical operator input (failure mode: JSON-RPC error `-32001`, `{"state":"paused"}`, message `Action rejected: session is currently paused.`). The run stopped without sending further input; `session_stop` was called.
- FreeFall MCP stdio: initialize → serverInfo `freefall` 1.30.0; tools/list → 9 tools; `freefall_set_mode(dry-run)` → `{mode:"dry-run"}`; `freefall_run_task("hi", dry_run, fake:demo, local)` → task_id 1 active; poll → `state:"done", outcome:"completed", notes:["dry run finished, nothing was sent to your apps"]`; `freefall_tasks` same; `freefall_stop` → `{stopped:true}`; `freefall_observe` returned `{seq:2,label:"Paused",mode:"dry-run",tasks:[...]}`. Result: **PASS** for offline dry-run MCP flow. Brain log: `brain listening on ws://127.0.0.1:8765/v1/session (provider=fake:demo decider=local)`.

**Observed failure modes / limitations**
- Physical input pauses DeskDive (safety feature); full 15/15 KOVA walkthrough and live overlay annotation were not reached. Re-run on an idle desktop using `deskdive-kova-live.mjs`.
- Recipe 2 live bug-specific reproduction remains untested (fixture mechanics only).
- FreeFall Windows preview is dry-run only; live app input/model action remains untested.
- `freefall_observe` image data was not saved/printed; only frame metadata is in evidence.
- Cleanup: DeskDive session stopped; KOVA debug app + Vite dev server terminated; FreeFall brain/MCP process killed; loopback ports 5173/9222/8765/48125/48120/47821 checked free.

**Verdict by recipe**
| Recipe | Status |
| --- | --- |
| 1 — DeskDive release smoke evidence pass | **PARTIAL LIVE** — 7/15 screens live in KOVA window + full fixture mechanics PASS; remaining screens/annotation need idle desktop |
| 2 — DeskDive visual bug repro | **MECHANICS ONLY** — fixture observe/annotate/stop PASS; live bug repro UNTESTED |
| 3 — FreeFall dry-run MCP task | **PASS (offline fake/dry-run MCP flow)** — live desktop action UNTESTED (Windows preview dry-run only) |


---

## Issue #395 live verification (2026-12-29, Windows 11): `desktop_control_status`, headless browser & scheduler

Evidence: [`automations/evidence/issue395-desktop-control-smoke.json`](../automations/evidence/issue395-desktop-control-smoke.json) plus raw `issue395-live-{main,restart,corrupt}.json`, `issue395-fs-checks.json`, `issue395-mock-requests.json`, `issue395-site-events.jsonl` and screenshots `issue395-*.png` in `automations/evidence/`. Issue: [#395](https://github.com/OQVIAN-GROUP/KOVA-WORK/issues/395).

**Setup**
- Host: Windows 11 Home 10.0.26300 x64, non-elevated desktop session; WebView2 159.0.4402.78; Tauri 2.13.1. **No Linux host/WSL/Docker on this box** — every Linux row is **BLOCKED** (static notes only).
- Build: `origin/main` `d900885` (v0.9.8) release exe + the two fixes found by this smoke (`src-tauri/src/browser.rs` async `browser_embed_open`; `src-tauri/src/desktop.rs` DeskDive `next_steps` doctor fix). Rebuilt `frontend-upgrade/dist` served on `127.0.0.1:5173`; real Tauri window driven over WebView2 CDP (:9365).
- Model: loopback OpenAI-compatible mock (`qa395-mock`, 127.0.0.1:48062) for every engine/agent turn — no provider credentials on this host, so no cloud model turn was run.
- Browser fixture: local page on `127.0.0.1:48095` (`#name`, `#secret` password, `#greet` button, `#out`, scroll filler) reporting `load`/`input`/`change`/`click`/`scroll` to `site-events.jsonl`, plus public `selenium.dev` web-form page and `quotes.toscrape.com/js/`.
- DeskDive v0.4.2 at `%LOCALAPPDATA%\DeskDive\bin\deskdive.exe` (`deskdive doctor --json` → `status:"ok"`, 6/6 checks ok, `next_steps:["deskdive run --text-only"]`), put on the app's `PATH` because the smoke redirects `LOCALAPPDATA`. FreeFall is not installed on this host.
- App data (`%LOCALAPPDATA%\com.oqvian.kova-agent`, `%LOCALAPPDATA%\kova-agent`, `%APPDATA%\kova-agent`, `%USERPROFILE%\.kova-agent`) backed up before the run and restored byte-for-byte afterwards (`restoreOK=true`, 920/53/7/7 files, 0 diffs); baseline `schedules.json` SHA-256 `78D811D1…537CF` restored (7 paused `qa199-*` routines, no `extensions.json`).

| Area | Check | Windows | Linux | Notes |
| --- | --- | --- | --- | --- |
| `desktop_control_status` | `id` validation | **PASS** | **BLOCKED** | Missing `id` → `invalid args id for command desktop_control_status: command desktop_control_status missing required key id` (4 ms); `id:"bogus"` → `unknown desktop control tool` (3 ms). |
| `desktop_control_status` | DeskDive detection + read-only doctor | **PASS** (after F2 fix) | **BLOCKED** | `installed:true`, `path C:\Users\User\AppData\Local\DeskDive\bin\deskdive.exe`, `doctorStatus:"ok"`, `doctorOk:true`, `doctorIssues:[]`, `mcpDiscovered:false`, `usable:false` (≈1.5 s incl. `deskdive doctor --json`). **Before F2 fix** the same healthy payload returned `doctorOk:false`, `doctorIssues:["deskdive run --text-only"]`, `usable:false`. |
| `desktop_control_status` | FreeFall status | **PASS** (not installed) | **BLOCKED** | `installed:false`, `path:null`, `usable:false`, `installHint:"Install from https://github.com/walidboulanouar/freefall and add \`freefall\` to PATH"`. FreeFall is not installed here. |
| DeskDive MCP registration + discovery | `mcp_server_add` → status → remove | **PASS** (after F2 fix) | **BLOCKED** | `mcp_server_add` stdio `command:"deskdive"`, `args:["mcp"]` → ok 7 ms, server listed enabled (full-path command is rejected: `Command must be a binary name only (no paths, whitespace, or shell characters)`). With MCP enabled: `desktop_control_status` → `mcpDiscovered:true`, `usable:true`, `doctorOk:true` (786 ms, probes `deskdive mcp` and finds the 6 tools). After `mcp_server_remove`: list `[]`, `mcpDiscovered:false`, `usable:false`. |
| Computer tab (Workbench) | `/computer` shows driver cards | **PASS** (after F2 fix) | **BLOCKED** | "Desktop control drivers" card with DeskDive badge **Discovered**, path + doctor summary; Freefall badge **Not installed** + install hint; "No active KOVA runs." Screenshot `issue395-computer-tab.png`. Before F2 fix DeskDive showed **Issues** + `deskdive run --text-only` even with MCP discovered. |
| DeskDive live actions | `desktop_observe` / `desktop_act` / `session_*` | **NOT RUN** | **BLOCKED** | Only status, registration, discovery and readiness were exercised here; live fixture/partial KOVA walkthrough is recorded in the #67 section above. |
| Headless `web_fetch` (curl, `renderJs` omitted) | Non-JS fetch semantics | **PASS** | **BLOCKED** | `https://example.com/` → `Example Domain` text (318 ms); `https://quotes.toscrape.com/js/` → page shell only (`Quotes to Scrape`, `Login`, `Next`), **no quotes** (1117 ms) — JavaScript is not executed without `renderJs`. |
| Headless `web_fetch` (`renderJs:true`) | Chrome/Edge headless DOM rendering | **PASS** | **BLOCKED** | Edge headless (`--headless=new --dump-dom --virtual-time-budget=5000`, DNS pinned with `--host-resolver-rules` MAP, temp profile): `quotes.toscrape.com/js/` → rendered quotes incl. Einstein and Rowling (3.9 s); `https://example.com/` → body (2.3 s); missing selenium page → `Page not found at that URL (HTTP 404).` (2.3 s). Requirements: Chrome/Edge/Chromium on PATH or in the standard Program Files / LocalAppData locations (Windows finder in `render_js_browser_candidates`); curl on PATH for the non-JS path; 60 s timeout and 16 MB response cap. |
| `web_fetch` edges / SSRF | 13 probes | **PASS** | **BLOCKED** | 13/13 matched: loopback + non-80/443 ports → `Only ports 80 and 443 are allowed for web_fetch`; `file:///C:/Windows/win.ini` → `Only http:// and https:// URLs are allowed`; `127.0.0.1:80`, `[::1]`, `169.254.169.254` → `Private, loopback, or link-local IP addresses are blocked`; `localhost` → `Private or local hosts are blocked`; embedded credentials, whitespace URL, DNS failure (`failing closed`) and HTTP 404 all surfaced as actionable errors. |
| Built-in browser: `browser_embed_open` input | Dangerous schemes | **PASS** | **BLOCKED** | `file:///C:/Windows/win.ini` and `javascript:alert(1)` → `Only http:// and https:// URLs are allowed` (7 ms / 6 ms). |
| Built-in browser: agent tools, empty state | `browser_tabs` / `browser_snapshot` / `browser_action` before any page | **PASS** | **BLOCKED** | `browser_tabs` → `{"source":"builtin","connected":true,"tabs":[]}` with note to call `open_tab`; `browser_snapshot` → `url:null` note; `browser_action open_tab` to `http://127.0.0.1:48095/test.html` → `Only ports 80 and 443 are allowed for web_fetch`, to `http://localhost/` → `Private or local hosts are blocked`; empty click selector → `browser_action click requires a CSS selector (1..256 chars)`; `hover` → `Unsupported browser_action kind: hover`. |
| Built-in browser: agent tools, public page | `open_tab` → `browser_tabs` → `browser_snapshot` → `fill` | **PASS** | **BLOCKED** | `open_tab https://www.selenium.dev/selenium/web/web-form.html` → `{"kind":"open_tab","ok":true,"source":"builtin",…}` (29 ms) and a native child WebView2 target `Web form` appears in CDP `/json/list`; `browser_tabs` lists `kova-browser` with that URL; `browser_snapshot` returns form text; `fill #my-text-id` → ok. |
| Built-in browser: pane toolbar + local fixture | UI navigation to localhost page | **PASS** | **BLOCKED** | `/browser` shows the toolbar; submitting `http://127.0.0.1:48095/test.html` loads `QA395 Local Fixture` **inside the native child webview** (CDP target URL/title + fixture `load` event at 127.0.0.1:48095). Screenshots: `issue395-browser-local-desktop.png` (composited window incl. child pane), `issue395-browser-local.png` (main webview), `issue395-browser-local-child.png` (child target), `issue395-browser-public-desktop.png`. |
| Built-in browser: `browser_snapshot` on localhost page | Snapshot of a local page | **PARTIAL** (F3) | **BLOCKED** | Returns `{"error":"Only ports 80 and 443 are allowed for web_fetch","source":"builtin","url":"http://127.0.0.1:48095/test.html"}`. Built-in `browser_snapshot` is not a live DOM snapshot: it re-fetches the URL with `run_web_fetch` (curl) through `validate_public_web_url`, so it returns static page text (no input state) and cannot snapshot localhost/non-80/443 pages that the toolbar can open. |
| Built-in browser: DOM actions on local fixture | scroll / fill / fill password / click | **PASS** (F4) | **BLOCKED** | `scroll dy:400`, `fill #name "qa395 typed via agent"`, `fill #secret "must-not-set"`, `click #greet` all returned `{"kind":…,"ok":true,"source":"builtin"}`. Fixture events confirm real DOM execution: `input`/`change` with the typed value, then `click` with `out:"Hello, qa395 typed via agent!"`. **No** `secret-input`/`secret-change` event was reported — the injected fill script skips `type=password` fields yet still returns `ok:true` (F4). |
| Built-in browser: Browser pane open (deadlock) | `browser_embed_open` from the webview | **PASS** (after F1 fix) | **BLOCKED** | **Before F1 fix:** opening the Browser pane (UI or agent `open_tab` event `kova:browser-open`) froze the whole app — `browser_embed_open` timed out after 10 s and every later IPC (`app_info`, `scheduler_parse`, `browser_embed_sync/close`) timed out at 3 s while the DOM/CDP stayed alive and the child webview never loaded the site. **After F1 fix:** `browser_embed_open` returns in 170 ms, `app_info` 6–16 ms and `scheduler_parse` 2–9 ms while the child webview is open, and the child target loads the page. |
| Scheduler: natural-language parser | Valid + invalid expressions | **PASS** | **BLOCKED** | 12 valid: `every 15m`→900s, `every 2h`→7200s, `every 1d`→86400s, `every 1m`→60s (floored), `every 365d`, `daily at 09:00`, `weekdays at 08:30`, `weekly on monday 10:00`, case-insensitive `WEEKDAYS AT 08:30`, surrounding whitespace, `daily at 9:00`, `weekly on Monday 10:00`. 10 rejected: `every 0m`, `every 366m`, `every 400m` (`interval quantity must be 1..=365`), `daily at 25:00`, `weekdays at 08:60` (`time out of range`), `weekly on funday 10:00` (`invalid weekday`), `*/5 * * * *`, `0 9 * * 1-5`, `whenever`, `""` (unrecognized / 1..=80 chars). Natural language only — no cron syntax, times are UTC. |
| Scheduler: upsert validation | Bad input | **PASS** | **BLOCKED** | Bad id `bad id!` → `invalid schedule id`; blank name/prompt → `name and prompt are required`; bad expression rejected; toggle/delete unknown id → `schedule '…' not found`; delete bad/empty id → `invalid schedule id`. |
| Scheduler: UTC next-run math | daily / weekdays / weekly | **PASS** | **BLOCKED** | `daily at 09:00` → `2026-12-29T09:00:00Z`; `weekdays at 08:30` → `2026-12-29T08:30:00Z` (Tuesday); `weekly on monday 10:00` → `2027-01-04T10:00:00Z` (Monday). All UTC; no timezone/locale setting. |
| Scheduler: `scheduler_due_missions` | read-only boundary, `advance:true`, overdue | **PASS** | **BLOCKED** | Interval `every 1h`: `nowMs = nextRun-1` → not due; `nowMs = nextRun` → due; `advance:false` leaves `nextRunMs` unchanged; `advance:true` moves it +3,600,000 ms; calling again at the same `nowMs` returns not due; overdue by 3h+ → returned once and `nextRunMs = nowMs + 3,600,000` (skips missed runs). Daily overdue → fires once and jumps to next 09:00 UTC after `nowMs` (`2027-01-02T09:00:00Z`). |
| Scheduler: pause / resume / truncation / re-upsert | State transitions | **PASS** (F8) | **BLOCKED** | Paused mission is excluded from due missions and keeps its `nextRunMs`; resume recomputes `nextRunMs = now + interval` (30 m window verified). Upsert trims and truncates name 80 / prompt 2000 / target 64 chars; empty/absent target defaults to `notification`. Re-upserting a paused routine resets `paused:false` (F8). |
| Scheduler: 64-routine cap | Cap + update at cap | **PASS** | **BLOCKED** | With the 7 baseline routines, 57 `qa395-cap-*` routines were created to reach 64; the 65th upsert failed with `schedule limit (64) reached`; updating an existing routine at the cap succeeded; the 57 were deleted, leaving the baseline 7. |
| Scheduler: unknown target | Backend vs Governor strict parser | **PASS** (F7) | **BLOCKED** | `scheduler_upsert` accepted `target:"shell:rm"` and returned it unchanged. Governor then showed `Error: Malformed scheduled mission list.` and hid all routines until the bad entry was deleted + Refresh (15/64 · 0 due, alert gone). |
| Scheduler: Governor UI | `/governor` → preview → save → pause → resume → delete | **PASS** | **BLOCKED** | Preview debounce shows `Parsed: Weekdays at 08:30 UTC`; `*/5 * * * *` shows the inline `unrecognized schedule '*/5 * * * *' — try 'every 15m', …` alert. Save → `Saved routine 'qa395-ui-routine'.`, form cleared, card listed (16/64 · 0 due); Pause → card shows **Resume**; Resume → **Pause**; Delete → `Deleted routine 'qa395-ui-routine'.`, card gone (15/64 · 0 due). Screenshots `issue395-governor-bad-target.png`, `issue395-governor-preview-error.png`, `issue395-governor-scheduler.png`. |
| Scheduler: persistence across restart | Kill app → relaunch → list/UI/due → delete | **PASS** | **BLOCKED** | After a full app restart the seeded `qa395-persist` routine matched name/prompt/target/`nextRunMs`/paused/raw schedule; `scheduler_due_missions` at its `nextRunMs` included it; Governor listed it with no alert (`issue395-governor-after-restart.png`); deleting it returned the 7 baseline routines. |
| Scheduler: corrupt `schedules.json` | Refuse to silently reset | **PASS** | **BLOCKED** | With `schedules.json` replaced by 61 bytes of unterminated JSON while the app was running, `scheduler_list` / `scheduler_due_missions` / `scheduler_upsert` / `scheduler_delete` all failed with `Invalid JSON in …\schedules.json: EOF while parsing a string at line 1 column 61; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry`; the file SHA-256 was unchanged; `scheduler_parse` still worked. Restored from backup. |
| Scheduler: mission execution | Does a due mission actually run? | **NOT IMPLEMENTED** (F6) | **BLOCKED** | Missions are storage + next-run math + UI only. The only production caller of `scheduler_due_missions` is `Governor.tsx` with `advance:false` (counts due routines); nothing calls `advance:true` or executes a mission prompt. |
| Linux | Any row above on Linux | **N/A** | **BLOCKED** | No Linux host/WSL/Docker on this QA box; no Linux PASS is claimed. |

**Findings (#395)**

| ID | Severity | Finding |
| --- | --- | --- |
| F1 | **High (fixed here)** | Opening the Browser pane froze the entire Windows app. `browser_embed_open` was a synchronous Tauri command calling `Window::add_child`; Tauri documents that `add_child` deadlocks on Windows in synchronous commands/event handlers (`tauri-2.13.1/src/window/mod.rs:1192-1195`, tauri-apps/wry#583). Measured before: `browser_embed_open` timed out at 10 s, then `app_info`/`scheduler_parse` timed out at 3 s while DOM/CDP was alive and the child webview never loaded. **Fix:** `browser_embed_open` is now `pub async fn` (runs off the main thread; the main thread keeps pumping), with `OPEN_LOCK` + a synchronous `embed_open_sync` helper (the async future never holds a non-`Send` `MutexGuard`); `browser_embed_sync`/`browser_embed_close`/`builtin_browser_*` stay sync (they only enqueue work / are called from agent worker threads). After: open 170 ms, IPC 6–16 ms, child page loads. |
| F2 | **High (fixed here)** | Healthy DeskDive v0.4.2 was reported unhealthy. `parse_deskdive_doctor` always appended top-level `next_steps` (`["deskdive run --text-only"]`) to `issues`, and `deskdive_healthy()` requires `issues.is_empty()`, so `doctorOk:false`, `usable:false` and the Computer tab showed **Issues** (not **Discovered**) even with the MCP tools discovered. **Fix:** `src-tauri/src/desktop.rs` only surfaces `next_steps` as issues when the status is not a recognized healthy value; regression test `healthy_doctor_next_steps_are_hints_not_issues`. |
| F3 | Medium | Built-in `browser_snapshot` is not a live DOM snapshot: it calls `run_web_fetch(url, false)` via `validate_public_web_url`, returning static curl text (no form/input state) and failing with `Only ports 80 and 443 are allowed for web_fetch` for localhost pages the Browser pane toolbar can open. |
| F4 | Low | Built-in `browser_action fill` refuses `type=password` inputs in the injected script (verified: the fixture received no `secret-input`/`secret-change` events) but still returns `{"ok":true}` — callers cannot tell the fill was skipped. |
| F5 | Low | Asymmetry: agent `browser_action open_tab` validates through `validate_public_web_url` (blocks loopback/private hosts and non-80/443 ports) while the Browser pane toolbar can open `http://127.0.0.1:<port>/` directly. |
| F6 | Medium | Scheduler has no execution runner: due missions are never advanced (`advance:true` has no production caller) and mission prompts are never run. It is a persistent routine store + next-run calculator + Governor UI. |
| F7 | Medium | `scheduler_upsert` accepts any target string (`shell:rm`); Governor's strict mission parser then rejects the whole list (`Error: Malformed scheduled mission list.`), hiding every routine until the bad entry is removed. Validate targets at the backend or make the UI parser resilient. |
| F8 | Low | Re-upserting an existing routine resets `paused` to `false`, silently re-enabling a paused routine. |
| F9 | Info | Scheduler accepts natural-language expressions only (`every Nm/h/d`, `daily at HH:MM`, `weekdays at HH:MM`, `weekly on <day> HH:MM`); cron syntax is rejected. `every 1m` floors at 60 s, quantity 1..=365, all times UTC (no timezone setting). `desktop_control_status("freefall")` on Windows: FreeFall is not installed here, so only the not-installed/hint path was verified. |

**Command log (Windows, v0.9.8 dev build `d900885` + F1/F2 fixes, 2026-12-29)**

```text
$ cargo build --release --manifest-path X:\src-tauri\Cargo.toml   # d900885 + browser.rs async fix + desktop.rs next_steps fix
$ powershell -File run-app-395.ps1   # backs up + restores app data; mock :48062; static dist :5173; fixture :48095; CDP :9365
  desktop_control_status deskdive  -> installed=true, doctorStatus=ok, doctorOk=true, doctorIssues=[], mcpDiscovered=false, usable=false
  mcp_server_add (stdio, command=deskdive, args=[mcp]) -> ok (7 ms)
  desktop_control_status deskdive  -> mcpDiscovered=true, doctorOk=true, usable=true (786 ms)
  /computer (Computer tab)         -> DeskDive "Discovered", Freefall "Not installed", "No active KOVA runs."
  mcp_server_remove                -> removed; mcpDiscovered=false, usable=false
  web_fetch example.com (curl)     -> Example Domain text (318 ms)
  web_fetch quotes.toscrape.com/js -> shell only, no quotes, without renderJs; with renderJs:true -> Einstein/Rowling quotes (3.9 s)
  web_fetch edges                  -> 13/13 probes matched (ports, schemes, loopback/private/link-local, creds, whitespace, DNS, 404)
  browser_embed_open file:// / javascript: -> "Only http:// and https:// URLs are allowed"
  browser_action open_tab selenium -> ok; child target "Web form"; tabs/snapshot/fill ok
  Browser toolbar -> http://127.0.0.1:48095/test.html; child target "QA395 Local Fixture" loads
  browser_action scroll/fill(#name)/fill(#secret)/click(#greet) -> ok; site events input/change/click "Hello, qa395 typed via agent!"; no secret-* events
  scheduler_parse                  -> 12 valid, 10 rejected (incl. */5 * * * *, 0 9 * * 1-5, every 0m/366m, daily at 25:00)
  scheduler_due_missions           -> read-only boundary nextRun-1/nextRun ok; advance:true rolls +3600 s; overdue fires once
  scheduler_upsert x57             -> count 64; 65th -> "schedule limit (64) reached"; delete x57 -> 7
  /governor                        -> preview "Parsed: Weekdays at 08:30 UTC"; invalid cron alert; Save/Pause/Resume/Delete ok
  restart app                      -> qa395-persist present + identical; Governor lists it; delete -> 7 baseline ids
  corrupt schedules.json           -> list/due/upsert/delete refuse ("refusing to reset or overwrite it"); sha unchanged
  restore                          -> restoreOK=true (920/53/7/7 files, 0 diffs; schedules sha 78D811D1...537CF)
# Linux: not executed (no Linux host) - every Linux row BLOCKED
```

---

## Issue #490 live verification (2026-01-02, Windows 11): DeskDive observe + approved fixture action through KOVA's MCP store

Evidence: consolidated [`automations/evidence/issue490-desktop-verification.json`](../automations/evidence/issue490-desktop-verification.json); raw `automations/desktop/evidence/issue490-{recipe-test,kova-mcp-observe,takeover-probe,fs-checks}.json`. Issue: [#490](https://github.com/OQVIAN-GROUP/KOVA-WORK/issues/490).

**Setup**
- Host: Windows 11 Home 10.0.26300 x64, single 1920×1080 @ 125% display; no Linux/Wayland/X11 or macOS host — those rows stay **BLOCKED**.
- DeskDive v0.4.2 at `%LOCALAPPDATA%\DeskDive\bin\deskdive.exe`; `deskdive doctor --json` → `status:"ok"`, 6/6 checks ok (**Physical input monitoring: active**, Input injection available, monitor, HUD scale, capture exclusion, Media Foundation H.264).
- KOVA target: installed `%LOCALAPPDATA%\KOVA AGENT\kova-agent.exe` **v0.10.2** driven over WebView2 CDP (:9374); model turns went to a loopback OpenAI-compatible mock (`qa490-mock`, 127.0.0.1:48073) — no cloud credentials. The DeskDive MCP server itself is the real v0.4.2 binary.
- Safe fixture: the committed WinForms **"KOVA DeskDive Fixture"** (`automations/desktop/desktop-fixture.ps1`, TextBox mirrored to a state file every 200 ms). The fixture script now force-raises its window with `AttachThreadInput` + `SetForegroundWindow` (the Windows foreground lock initially left another app focused; the recipe's exact-title guard still aborts before any action unless the fixture is the active window).
- App data (`%LOCALAPPDATA%\com.oqvian.kova-agent`, `%LOCALAPPDATA%\kova-agent`, `%APPDATA%\kova-agent`, `%USERPROFILE%\.kova-agent`, `%USERPROFILE%\.kova`) backed up before the run and restored byte-for-byte afterwards (`restoreOK=true`, 0 diffs; no leftover `kova-agent` processes).

**Verified live**

| Check | Result | Evidence |
| --- | --- | --- |
| Fixture recipe (`deskdive-recipe-test.py`) | **PASS** (6.8 s) | Fixture focused (`WindowsForms10.Window…` / `KOVA DeskDive Fixture`); `desktop_observe` returned the active fixture window; `desktop_act` Ctrl+A → `executed`; marker text injection → `executed` and `stateContainsMarker:true`; newline text → fail-closed `isError:true` ("Action requires local confirmation, which is unavailable on the active overlay."); `overlay_annotate` → `executed`; `session_status` ready → `session_stop` → `terminated` (and status after stop `terminated`). |
| KOVA MCP store registration | **PASS** | `mcp_server_add({id:"deskdive", transport:"stdio", command:"<…>\deskdive.exe", args:["mcp"]})` → ok; `mcp_server_list` contains the server. |
| Mounted tool definitions | **PASS** (6 tools) | `mcp_server_tools("deskdive")` → `desktop_act`, `desktop_observe`, `overlay_annotate`, `session_resume`, `session_status`, `session_stop` with descriptions/input schemas. `desktop_control_status("deskdive")` → `installed:true`, `doctorOk:true`, `doctorStatus:"ok"`, `mcpDiscovered:true`, `usable:true`. |
| Read-only `desktop_observe` **through KOVA** | **PASS** | Engine turn (mock model) called the mounted `mcp__deskdive__desktop_observe`; run `completed`, tool `ok:true` (844-byte result); parsed `active_window.title = "KOVA DeskDive Fixture"` (bounds 950×538 @ 485,271), with `observation_id`/`envelope`/`monitors` metadata. Image/base64 keys are stripped by the QA driver and no desktop screenshots are committed — fixture text/metadata only. |
| Approved low-risk action | **PASS** | The recipe's explicitly approved action: Ctrl+A then the marker string typed **into the focused fixture only**; the fixture state file contained the marker. No other window received input (strict title guard). |
| Stop / physical takeover | **STOP PASS; synthetic takeover NOT TRIGGERED** | `session_stop` → `terminated` in both the recipe and the separate `deskdive-takeover-probe.py`. The probe's synthetic mouse jitter did **not** flip the session to `paused` (DeskDive may filter injected input or require a larger/real movement); doctor reports physical-input monitoring **active**, and a real-operator takeover pause (`-32001 session is currently paused`) was recorded in the Issue #67 run above. Marked honestly rather than claiming a re-verified physical pause. |
| Linux/Wayland/X11, macOS | **BLOCKED** | No such host on this QA box. |

**Command log (Windows, 2026-01-02)**

```text
$ deskdive doctor --json                         -> status ok, 6/6 checks ok (Physical input monitoring active)
$ python automations/desktop/deskdive-recipe-test.py --deskdive %LOCALAPPDATA%\DeskDive\bin\deskdive.exe
                                                 -> result PASS (key/text executed, marker in state file,
                                                    newline fail-closed, annotate executed, stop terminated)
$ powershell -File run-live-490.ps1              -> backup app data; fixture + mock :48073 + installed app CDP :9374
  mcp_server_add deskdive (stdio, <abs path> mcp) -> ok
  mcp_server_tools deskdive                       -> 6 tools
  desktop_control_status deskdive                 -> installed/doctorOk/mcpDiscovered/usable = true
  engine_run_start (qa490-mock) -> mcp__deskdive__desktop_observe -> completed, ok, active = KOVA DeskDive Fixture
  deskdive-takeover-probe.py                      -> stop terminated; synthetic-input pause not triggered (recorded)
  restore                                         -> restoreOK=true, 0 diffs, leftover kova-agent = 0
```

**Harness additions (this PR)**
- `automations/desktop/desktop-fixture.ps1`: force-foreground via `AttachThreadInput`/`SetForegroundWindow` so the controlled fixture can own focus under the Windows foreground lock.
- `automations/desktop/deskdive-takeover-probe.py`: best-effort synthetic-input pause probe + `session_stop` verification (writes `issue490-takeover-probe.json`).

---

## Recipe verification log

Record each real test run here (do not mark a recipe tested until it was actually run on that OS):

| Date | Recipe | OS | DeskDive / FreeFall version | Result | Evidence / notes | Tester |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-24 | 1–3 documented | — | upstream docs only | **Not run** (initial docs pass) | Upstream README/SKILL reviewed; KOVA `desktop.rs` contract checked | `@hsaif2208-a11y` |
| 2026-12-24 | Install + doctor | Windows 11 Home 10.0.26300 x64 | DeskDive v0.4.2 (SHA-256 verified release zip) | **PASS** | `deskdive doctor --json` → `status:"ok"`, 6/6 checks ok (physical input monitoring, input injection, monitor 1920×1080 @ 125% / 1.25x HUD, capture exclusion, Media Foundation H.264 screen recording) | `@hsaif2208-a11y` |
| 2026-12-24 | 1 & 2 MCP mechanics (controlled fixture) | Windows 11 | DeskDive v0.4.2 | **PASS** | `python automations/desktop/deskdive-recipe-test.py` → `result:"PASS"`: key chord executed, text executed + marker in state file, newline text failed closed with local-confirmation reason, overlay annotate executed, stop → `terminated` | `@hsaif2208-a11y` |
| 2026-12-24 | 3 offline dry-run/guide demo | Windows 11 | FreeFall v0.3.0 Windows preview (SHA-256 verified MSI, admin-extracted) | **PASS (dry-run only)** | `python automations/desktop/freefall-offline-demo.py --freefall-root <extracted>\\PFiles64\\Freefall` → brain listening on loopback, dry-run exit 0 / 5 `ok=true`, guide exit 0 / 2 `ok=true`, dry-run notice printed | `@hsaif2208-a11y` |
| 2026-12-24 | 1 live vs KOVA window (Issue #67) | Windows 11 | DeskDive v0.4.2 | **PARTIAL** (7/15 screens; paused on physical input) | `node automations/desktop/deskdive-kova-live.mjs` → real clicks verified Overview, Workspaces, Relay chat, Webhook server, Governor, Evals, AI Team; then `-32001 session is currently paused`; no error text; session_stop called | `@hsaif2208-a11y` |
| 2026-12-24 | 3 MCP stdio offline (Issue #67) | Windows 11 | FreeFall v0.3.0 Windows preview | **PASS (offline dry-run only)** | `python automations/desktop/freefall-mcp-test.py ...` → 9 tools, dry-run task completed with dry-run note, stop stopped, observe metadata; no real desktop input | `@hsaif2208-a11y` |
| pending | Full 15/15 KOVA walkthrough + live annotation (recipe 1), live bug repro (recipe 2), live FreeFall action (recipe 3), macOS + Linux runs | - | - | **Not run** | Needs idle desktop for DeskDive, packaged/live target, live FreeFall support/model keys, and macOS/Linux hosts | - |
| 2026-12-29 | `desktop_control_status` + DeskDive MCP registration/discovery + Computer tab (Issue #395) | Windows 11 Home 10.0.26300 x64 | DeskDive v0.4.2 (`deskdive doctor --json` 6/6 ok) | **PASS** (after F2 fix) | `installed:true`, `doctorStatus:"ok"`, `doctorOk:true`, `doctorIssues:[]`; `mcp_server_add(stdio, deskdive mcp)` → `mcpDiscovered:true`, `usable:true`; Computer tab DeskDive **Discovered**, Freefall **Not installed**; remove → `mcpDiscovered:false`, `usable:false`. Before F2 fix: `doctorOk:false`, `doctorIssues:["deskdive run --text-only"]`, **Issues** badge. Evidence `issue395-desktop-control-smoke.json`, `issue395-computer-tab.png` | `@hsaif2208-a11y` |
| 2026-12-29 | Built-in browser pane/tools + headless `web_fetch` (Issue #395) | Windows 11 | WebView2 159.0.4402.78 / Edge headless / DeskDive n/a | **PASS** (after F1 fix; F3/F4/F5 findings) | Headless `web_fetch renderJs:true` rendered JS quotes, example.com, 404; curl mode got shell only (no JS); 13/13 SSRF/scheme/port probes matched; `open_tab` public page in native child webview (tabs/snapshot/fill ok); toolbar opened local fixture 127.0.0.1:48095; scroll/fill/click confirmed by fixture events (password fill skipped, F4); `browser_embed_open` deadlock fixed (F1: pre-fix all IPC timed out, post-fix 170 ms open / 6–16 ms IPC) | `@hsaif2208-a11y` |
| 2026-01-02 | Fixture recipe re-run + KOVA MCP-store observe + approved action (Issue #490) | Windows 11 Home 10.0.26300 x64 | DeskDive v0.4.2 (doctor 6/6 ok) | **PASS** | `deskdive-recipe-test.py` → PASS: observe fixture, Ctrl+A + marker text executed (state file marker), newline fail-closed, annotate executed, stop→terminated. Through installed KOVA v0.10.2: MCP add ok, 6 mounted tools, `desktop_control_status` mcpDiscovered/usable=true, engine `mcp__deskdive__desktop_observe` ok with active window = KOVA DeskDive Fixture. Synthetic mouse-jitter takeover probe did not pause (injected events); real-operator pause covered by #67; stop re-verified. Evidence `issue490-desktop-verification.json` + `automations/desktop/evidence/issue490-*.json` | `@hsaif2208-a11y` |
| 2026-12-29 | Routine scheduler IPC + Governor UI + restart/corrupt persistence (Issue #395) | Windows 11 | n/a (KOVA built-in) | **PASS** (F6–F8 findings) | 12 valid / 10 rejected expressions; validation errors; UTC math; due boundary + `advance:true` + overdue single fire; pause/resume; 64 cap; Governor preview/save/pause/resume/delete; restart persistence; corrupt `schedules.json` refused unchanged. Storage/UI only — no mission execution runner (F6); unchecked target breaks Governor parser (F7); re-upsert resets paused (F8). Evidence `issue395-live-{main,restart,corrupt}.json`, `issue395-governor-*.png` | `@hsaif2208-a11y` |
| pending | `desktop_control_status` / headless browser / scheduler on Linux, and live DeskDive MCP tool actions on Linux/macOS | - | - | **BLOCKED (Linux/macOS host); Windows live actions DONE (#490)** | Windows live DeskDive observe + approved fixture action + stop verified in #490 (2026-01-02); Linux/Wayland/X11 and macOS rows still need their hosts | - |
