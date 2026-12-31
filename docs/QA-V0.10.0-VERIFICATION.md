# v0.10.0 Release Verification — Signed Auto-Updater, Exa `web_search`, MCP Auto-Discovery & Compaction (`#431`)

Verified: 2026-12-31 by `@hsaif2208-a11y` on Windows 11 Home 10.0.26300 x64 (no Linux host on this QA box).
Release under test: **v0.10.0** (`KOVA.AGENT_0.10.0_amd64.AppImage`, `KOVA.AGENT_0.10.0_x64-setup.exe`, `latest.json`, `.sig` files). Latest release at test time: **v0.10.2** (`2026-12-30T17:16:52Z`) — the live updater test goes from the installed v0.10.0 exe to the current `latest.json` (v0.10.2) through the real GitHub endpoint; the feature checks run on the installed v0.10.2 exe.

Evidence: [`automations/evidence/issue431-v0100-verification.json`](../automations/evidence/issue431-v0100-verification.json) (37/37 checks PASS) and the raw artifacts listed at the bottom. Machine-readable summary in `docs/QA-MATRIX.md`.

## Verdict

| Area | Windows | Linux | Notes |
| --- | --- | --- | --- |
| v0.10.0 release artifacts (size, SHA-256 vs GitHub digest) | **PASS** | **PASS (static)** | All 5 assets match the GitHub API digests (`AppImage` 87,996,920 B sha256 `b7e6c38e…`; `setup.exe` 7,068,895 B sha256 `d9ead76d…`; s. below). |
| `latest.json` (v0.10.0) structure + signatures | **PASS** | **PASS (static)** | `version 0.10.0`, `linux-x86_64` + `windows-x86_64` entries; both `signature` values equal the corresponding `.sig` file contents; URLs point at the v0.10.0 assets. |
| Minisign signature verification (embedded updater pubkey) | **PASS** | **PASS (static)** | Key `FA74241B442F14F2` decoded from `tauri.conf.json` at tag `v0.10.0` (identical to current `main`). `minisign-verify 0.3.2` verifies both v0.10.0 artifacts; a 1-byte tampered copy of `setup.exe` is rejected. v0.10.2's `latest.json` signature also verifies against the v0.10.2 `setup.exe` (sha256 `641a4363…`, 10,516,039 B). |
| AppImage live smoke | **N/A** | **BLOCKED** | No Linux host/WSL/Docker. Static only: ELF64 x86-64, AppImage magic `AI\x02` (type 2) at offset 8, squashfs (`hsqs`) superblock at offset 194183. |
| Windows installer smoke (`KOVA.AGENT_0.10.0_x64-setup.exe`) | **PASS** | — | Silent install `/S` exit 0 over the existing 0.10.2 install → `%LOCALAPPDATA%\KOVA AGENT\kova-agent.exe` FileVersion 0.10.0 (24,853,504 B), uninstall registry `DisplayVersion 0.10.0`. |
| In-app update check (installed v0.10.0 → GitHub `releases/latest/download/latest.json`) | **PASS** | **BLOCKED** | `app_check_update` → `{configured:true, updateAvailable:true, currentVersion:"0.10.0", latestVersion:"0.10.2", notes:"KOVA AGENT v0.10.2"}`. Settings → Updates panel + banner show **Update available: v0.10.2** with **Install & restart**. |
| Live download progress (`updater:progress`) + UI | **PASS** | **BLOCKED** | Clicking the real **Install & restart** button streamed **629** `updater:progress` events (`downloaded`/`total` bytes); last event `downloaded=10,516,039 == total` (the exact v0.10.2 `setup.exe` size). UI button progressed `Installing…` → `Installing… 2% → 7% → … → 98% → 99% → 100%`. |
| Live `app.restart()` into the updated app | **PASS** | **BLOCKED** | App process closed 23.1 s after click; new WebView2 target appeared 38.1 s after click; `app_info` = **0.10.2**; `app_check_update` → `{updateAvailable:false, currentVersion:"0.10.2"}`; Settings → Updates shows **You're up to date — v0.10.2 is the latest available version**. Installed `kova-agent.exe` = 25,843,712 B sha256 `ECC594BC…` (identical to the pre-test 0.10.2 install); registry `DisplayVersion 0.10.2`. |
| Zero-key `web_search` (Exa Public MCP) | **PASS** | **BLOCKED** | No Exa/Brave/Tavily key configured (no secrets/vault file in `~/.kova-agent/hive`; none added). Tool `web_search` called with `{query:"Kubernetes official documentation", limit:3}` → `ok:true`, output `Web search results … (source: Exa)` with live results (`Title: Kubernetes Documentation | Kubernetes`, `URL: https://kubernetes.io/docs/home/`, highlights…) — the zero-key Exa MCP text shape (not the numbered keyed-API format), wrapped as untrusted external data and returned to the model. |
| Repo-local `.mcp.json` discovery + execution | **PASS** | **BLOCKED** | Trusted scratch repo with `.mcp.json` → `mcpServers.qa431 = {command:"node", args:["<scratch>/mcp-echo-server.mjs"]}`. Run with `capabilities.mcpBinding:true`, `toolAccess:"always"`: 43 tools offered including **`mcp__qa431__echo`**; tool call `{text:"hello-mcp-431"}` → `ok:true`, output `QA431-MCP-ECHO: hello-mcp-431` (untrusted-wrapped), returned to the model. |
| `start_preview` → `bg_stop` | **PASS** | **BLOCKED** | `start_preview {path:"site", port:4317, open_browser:false}` → `Preview running at http://127.0.0.1:4317/ (id=preview-4317, …)`; HTTP GET from the mock between turns → **200** with `qa431 preview ok`; `bg_stop {id:"preview-4317"}` → `Stopped preview server preview-4317`; next GET → **ECONNREFUSED** (also confirmed after the run). |
| `session_search` | **PASS** | **BLOCKED** | Session A (`esess-1798659946717-7`) created with the codeword `zephyr-431-session-marker`; session B called `session_search {query:"zephyr-431-session-marker", limit:5}` → `ok:true`, JSON hits include session A's `run_completed`/`assistant_message` excerpts containing the codeword and "lantern archive". |
| `create_skill` | **PASS** | **BLOCKED** | `create_skill {name:"QA431 Echo Skill", description:"…", body:"# QA431 Echo Skill …"}` → `Created skill 'qa431-echo-skill' at C:\Users\User\.kova\skills\qa431-echo-skill\SKILL.md (active immediately with zero restart)`; file on disk with front-matter `name`/`description` + body. |
| `/compact <focus>` | **PASS** | **BLOCKED** | `engine_session_compact {sessionId, keepRecent:1, focus:"deployment checklist rollback canary"}` (same command the `/compact <focus>` composer action calls; the UI sends `keepRecent:4`) → `compacted:true`, `summarizedEvents:6`, summary starts `## Focus\ndeployment checklist rollback canary` + `## Primary Request & Goal` + timeline; `session_compacted` event appended to `agent_events` (`beforeTokens:283`, `estimatedTokens:217`). |
| 85 % auto-compaction | **PASS** | **BLOCKED** | Setting `autoCompactThresholdPct = 85` (default, not patched). Mock turn 1 reported `prompt_tokens=115000 + completion 200 = 115200 ≥ 85 % × 128000 = 108800` → the loop auto-compacted before turn 2: `session_compacted` event in `agent_events` (seq 6, `summarizedEvents:2`, summary with goal/timeline) and the run completed (`turns:2`). Control run with `50100 < 108800` tokens has **no** `session_compacted` event. |
| Data safety | **PASS** | — | Real app-data dirs (`%LOCALAPPDATA%\com.oqvian.kova-agent` 937 files, `%LOCALAPPDATA%\kova-agent` 78, `%APPDATA%\kova-agent` 7, `%USERPROFILE%\.kova-agent` 7, `%USERPROFILE%\.kova` 2) backed up byte-for-byte before each live run and restored afterwards — **0 diffs**, `restoreOK=true` for both runs. Installed app ends at v0.10.2 (same `kova-agent.exe` sha256 as before the test); no leftover `kova-agent` processes. |

## Detail

### 1. Static release verification (v0.10.0)

| Asset | Bytes | SHA-256 (file) | GitHub API digest |
| --- | --- | --- | --- |
| `KOVA.AGENT_0.10.0_amd64.AppImage` | 87,996,920 | `b7e6c38ebc2a66a97e3fa4cf0d68f210fc1c67d02d70e3af445d22148c9cd707` | match |
| `KOVA.AGENT_0.10.0_amd64.AppImage.sig` | 444 | `9439dd8c9f0c05a2ba452810be537e67266cc3b2d669e444373ce0d80a665ee9` | match |
| `KOVA.AGENT_0.10.0_x64-setup.exe` | 7,068,895 | `d9ead76d6429000e21f0ea3bedeea9e7fe165662f123dd30d70b1231ca54c518` | match |
| `KOVA.AGENT_0.10.0_x64-setup.exe.sig` | 444 | `65f18a356849fecc8eba5ffb39a25cce32460a0e23d63f4fbd95158c45c888c8` | match |
| `latest.json` | 1,347 | `fc05131f7fca2be44c9d5a345fc1d1fc0c7d83c5d8b053e625368964f71aa75b` | match |

- `latest.json` (v0.10.0): `version: "0.10.0"`, `pub_date: "2026-12-29T23:39:08.744Z"`, platforms `linux-x86_64` and `windows-x86_64`; each `signature` equals the matching `.sig` file; URLs: `https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/download/v0.10.0/…`.
- Updater pubkey from `git show v0.10.0:src-tauri/tauri.conf.json` → base64 decoded: `untrusted comment: minisign public key: FA74241B442F14F2` / `RWTyFC9EGyR0+uHY09WqcB45fKytSdkR24ijXOzjLZTQVnUNJiKUfQ11` (key id `F2142F441B2474FA`). Identical to current `main`'s `tauri.conf.json`.
- `minisign-verify 0.3.2` (small offline CLI built from the cached crate, same algorithm as `tauri-plugin-updater`): v0.10.0 AppImage **ok**, v0.10.0 `setup.exe` **ok**, tampered `setup.exe` copy **rejected**.
- v0.10.2 (what `/releases/latest/download/latest.json` returns now): `latest.json` `version: "0.10.2"`, windows signature verifies against `KOVA.AGENT_0.10.2_x64-setup.exe` (10,516,039 B, sha256 `641a4363dbd4674a82f04a360a2b81ab06841c15dbb0bf29bc60eb1946f69a15`; identical to `D:\Kova\KOVA.AGENT_0.10.2_x64-setup.exe`).
- AppImage static structure: ELF64, magic at offset 8 `41 49 02` (AppImage type 2), squashfs `hsqs` at offset 194183. **Live AppImage run is BLOCKED** (no Linux host/WSL/Docker).

### 2. Live updater flow (installed v0.10.0 → v0.10.2)

Command log (abridged; full log in `automations/evidence/issue431-updater-run2.log`):

```
KOVA.AGENT_0.10.0_x64-setup.exe /S            -> exit 0
installed kova-agent.exe FileVersion 0.10.0    (24,853,504 bytes, registry DisplayVersion 0.10.0)
launch installed exe with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9371
app_info                                      -> {name:"KOVA AGENT", version:"0.10.0", runtime:"rust-tauri-v2"}
Settings -> Updates -> Check for updates
app_check_update                              -> {configured:true, updateAvailable:true, currentVersion:"0.10.0",
                                                  latestVersion:"0.10.2", notes:"KOVA AGENT v0.10.2"}
panel / banner                                -> "Update available: v0.10.2 … Current version v0.10.0 · Latest v0.10.2"
click "Install & restart"
  samples: 104ms "Installing…" | 1215ms "Installing… 2%" | 1319ms "7%" | 1437ms "8%" | … | 6705ms "99%" | 6816ms "100%"
  updater:progress events: 629, last {downloaded: 10516039, total: 10516039}
  old page closed at 23101 ms after click
  new CDP target (http://tauri.localhost/, "KOVA WORK") appeared 38113 ms after click
app_info (restarted)                          -> version "0.10.2"
app_check_update (restarted)                  -> {configured:true, updateAvailable:false, currentVersion:"0.10.2"}
Settings -> Updates (restarted)               -> "You're up to date  v0.10.2 is the latest available version.
                                                  Current version v0.10.2"
installed dir                                 -> kova-agent.exe FileVersion 0.10.2, 25,843,712 bytes,
                                                  sha256 ECC594BCD67EF145DFE89B34F84563A1B992AB2AC5D2E58637138D15D296035C
                                                  registry DisplayVersion 0.10.2
```

Notes:
- The first driver attempt (`issue431-updater-run1.log`) installed v0.10.0 and confirmed `app_check_update` via IPC, but sampled the Updates panel before its auto-check ran and did not click Install & restart. The driver was fixed to click **Check for updates** explicitly; the second run completed the full flow above. The installed app ends at v0.10.2 with the same `kova-agent.exe` sha256 as the pre-test 0.10.2 install.
- Installed-dir files that changed during the update: `kova-agent.exe`, `ox-ctx.exe`, `uninstall.exe` (all back to the 0.10.2 versions/hashes).
- Screenshot after restart: `automations/evidence/issue431-updater-after-restart.png` (Settings → Updates: "You're up to date v0.10.2 is the latest available version. Current version v0.10.2").

### 3. Live feature matrix (installed v0.10.2 exe, loopback mock model)

Method: the installed `%LOCALAPPDATA%\KOVA AGENT\kova-agent.exe` (0.10.2) was launched over WebView2 CDP (:9372) with a loopback OpenAI-compatible mock (`qa431-mock` → `127.0.0.1:48071/v1`, model `mock-coder`) scripting each scenario. `engine_run_start` / `engine_run_poll` were invoked with the same payload shape the frontend sends (`toolAccess: "always"`, `capabilities.mcpBinding: true`, `pluginsSkills: true`, `permissionMode: "bypass"`, `secretName: null`). Scratch repo `scratch-features` was added as a trusted repo. The only real network call was Exa MCP for `web_search`; the full request/response log is `automations/evidence/issue431-mock-requests.json` and the summary `issue431-features-analysis.json`.

| Feature | Scenario result |
| --- | --- |
| Zero-key `web_search` | `web_search` tool offered; call `{query:"Kubernetes official documentation", limit:3}` → `ok:true`; result `(source: Exa)` with `Title: Kubernetes Documentation \| Kubernetes`, `URL: https://kubernetes.io/docs/home/`, highlights; delivered to the model wrapped in `<untrusted_external_data source="web_search">`. No Exa/Brave/Tavily key present. |
| `.mcp.json` discovery + execution | First request advertised 43 tools including `mcp__qa431__echo` (from `.mcp.json` `mcpServers.qa431`). Call `{text:"hello-mcp-431"}` → `ok:true`, `QA431-MCP-ECHO: hello-mcp-431`. |
| `start_preview` → `bg_stop` | `start_preview {path:"site", port:4317, open_browser:false}` → `id=preview-4317`; probe → **200**, body contains `qa431 preview ok`; `bg_stop {id:"preview-4317"}` → `Stopped preview server preview-4317`; probe → **ECONNREFUSED**. |
| `session_search` | Earlier session `esess-1798659946717-7` (created with `zephyr-431-session-marker`) found from a new session; JSON hits include its `run_completed` and `assistant_message` excerpts. |
| `create_skill` | `Created skill 'qa431-echo-skill' at C:\Users\User\.kova\skills\qa431-echo-skill\SKILL.md (active immediately with zero restart)`; file exists with YAML front-matter + body. |
| `/compact <focus>` | `engine_session_compact` with `focus:"deployment checklist rollback canary"` → `compacted:true`, `summarizedEvents:6`, summary starts `## Focus\ndeployment checklist rollback canary`, then `## Primary Request & Goal` and `## Recent Progress & Timeline`; `session_compacted` event appended (totalEvents 16→17). |
| 85 % auto-compaction | Default threshold `autoCompactThresholdPct: 85`. Turn 1 mock usage `prompt_tokens=115000, completion_tokens=200` → context 115,200 ≥ 108,800 (85 % of the 128,000-token window for `mock-coder`) → `session_compacted` event written at seq 6 (`summarizedEvents:2`, `beforeTokens:69`) before turn 2; run completed in 2 turns. Control run at 50,100 tokens: no `session_compacted` event. |

### 4. Findings / gaps

- **F1 (Info, environment):** No Linux host/WSL/Docker on the QA box → the `v0.10.0` AppImage could not be launched or updated live. Static verification (ELF64, AppImage type 2, squashfs, sha256, minisign) passed; live Linux updater/AppImage rows are **BLOCKED** and should be run in the Linux CI / a Linux host (`APPIMAGE` writable-directory check in `updater.rs` is unit-tested only).
- **F2 (Low, UX):** Settings → Updates only auto-checks on first visibility (`useAppUpdater` `autoCheckedRef`). When the screen opens before the check resolves, the panel briefly shows "Not checked yet … Current version Unknown"; clicking **Check for updates** resolves it. The update banner appears once the check completes.
- **F3 (Info):** Update checks always query `releases/latest/download/latest.json`; at test time that offered **v0.10.2** to an installed v0.10.0 (the v0.10.0 `latest.json` asset itself is still correct and was statically verified).
- **F4 (Info):** The `/compact <focus>` and 85 % auto-compaction rows were verified at the engine IPC + SQLite `agent_events` level (`engine_session_compact`, `engine_run_start`) rather than by typing into the composer; the composer slash-command parsing is covered by the frontend unit tests. Cloud model turns were not run (loopback mock only).
- **F5 (Info):** `create_skill` writes to the real user home (`~/.kova/skills/<slug>/SKILL.md`); the test skill was removed by restoring the `~/.kova` backup after the run.

### 5. Raw artifacts

- `automations/evidence/issue431-release-static.json` — sizes, sha256 vs GitHub digests, `latest.json` comparison, minisign results, AppImage static fields.
- `automations/evidence/issue431-updater-live.json`, `issue431-updater-fs-checks.json`, `issue431-updater-run2.log` (and `issue431-updater-run1.log`) — live updater driver report, fs/install checks, harness logs.
- `automations/evidence/issue431-updater-after-restart.png` — Settings → Updates after the restart ("You're up to date v0.10.2").
- `automations/evidence/issue431-features-live.json`, `issue431-features-analysis.json`, `issue431-db-events.json`, `issue431-features-fs-checks.json`, `issue431-mock-requests.json`, `issue431-features-run.log` — feature scenarios, DB event inspection, harness logs.
- `automations/evidence/issue431-v0100-verification.json` — consolidated evidence with the 37 automatic checks.
