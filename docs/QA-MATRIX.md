# KOVA AGENT — Cross-OS Manual QA Smoke Matrix

Single repeatable QA checklist for verifying packaged KOVA AGENT builds before a release tag. Use it alongside [`automations/E2E-SMOKE-CHECKLIST.md`](../automations/E2E-SMOKE-CHECKLIST.md) (automated/HTTP probes) and [`RELEASE-CHECKLIST.md`](../RELEASE-CHECKLIST.md).

Status values: **PASS**, **FAIL**, **PARTIAL**, **NOT RUN**, **N/A**. Record the OS, version tag, commit, date, and real notes — never mark an item PASS without doing it.

## Release under test

| Field | Value |
| --- | --- |
| Version tag | `v0.8.13` |
| Commit | `d309a6cce` (Linux first pass, 2026-12-25) |
| Tester | `@hsaif2208-a11y` lane (automated/CLI pass on Linux) |
| OS | Linux (CachyOS/Arch, Wayland session) |

## First-pass matrix — Linux (v0.8.13, 2026-12-25)

This first pass covers the automated/CLI verification available on the Linux workstation. Desktop-GUI interactions that need a live app window were **not** exercised in this pass and are marked `NOT RUN` for the manual sweep.

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Install / launch | Release version consistent (`npm run check:links`), app builds, packaged installer launches | **PARTIAL** | NOT RUN | NOT RUN | Linux: `npm run check:links` → `✓ release links consistent at v0.8.13`; `npm --prefix frontend-upgrade run build` and `npm --prefix frontend-upgrade test` (100/100) pass; Rust `cargo test` (70 lib tests + 3 opencode-helper tests) + clippy clean. Actual installer/GUI launch not run in this pass. |
| Workspace switching | Switch company/personal workspace, inspector data stays scoped | **PASS** (tests) | NOT RUN | NOT RUN | `workspaces::tests::default_workspaces_are_isolated`, `workspace_id_validation_blocks_traversal`, `comms::tests::workspace_queries_stay_isolated`; frontend `workspace.test.mjs`, `workspaceController.test.mjs`, `peopleRevisions.test.mjs`. GUI click-through pending. |
| Relay chat | Send message, live `relay:message` event, workspace/room isolation | **PASS** (tests) | NOT RUN | NOT RUN | `relay::tests::workspace_boundary_isolates_rooms_and_messages`, `room_isolation_and_message_validation`, `relay_auth_helpers_fail_closed`, persistence/pruning tests; frontend `relayChat.test.mjs`. Live loopback send/stream smoke pending app launch. |
| Governor | Breakers trip/cool down/recover; budget ok/warn/exceeded; CLI status | **PARTIAL** (tests) | NOT RUN | NOT RUN | `governor::tests::circuit_breaker_trips_cools_down_and_recovers`, `budget_check_returns_ok_warn_and_exceeded`, `reflection_filter_matches_domain_and_query`; frontend `governorEvals.test.mjs`. `harness_cli_status` has no unit test and was not exercised in this pass; verify CLI status manually in the app. |
| Evals | `evals_run` fixed suite, history/compare, task-suite self-check | **PASS** (CLI/tests) | NOT RUN | NOT RUN | `python3 evals/run_evals.py self-check` → `6/6 task(s) valid`; Rust `evals::tests::compare_computes_exact_deltas`; frontend `governorEvals.test.mjs`. GUI Run eval pending. |
| Checkpoints | Save/restore round trip; untracked collision guard aborts restore | **PASS** (tests) | NOT RUN | NOT RUN | `checkpoint::tests::checkpoint_restore_aborts_on_untracked_file_collision`, `checkpoint_restore_aborts_on_file_dir_conflicts_both_directions`, `checkpoint_save_list_and_restore_round_trip`, `valid_cp_id_blocks_traversal`. GUI restore confirmation pending. |
| Vault | Secret names validated; round trip with `0600` permissions; no plaintext on disk | **PASS** (tests) | NOT RUN | NOT RUN | `secrets::tests::vault_round_trip_and_unix_mode_0600`, `validates_secret_names`, `keychain_entry_keeps_no_plaintext_on_disk`. |
| Keyboard / theme | Light/dark toggle, keyboard shortcuts, command palette, focus visibility | **PARTIAL** (tests) | NOT RUN | NOT RUN | Frontend `shortcuts.test.mjs`, `palette.test.mjs`, `uiStates.test.mjs`, `storage.test.mjs` (theme persistence) pass; visual light/dark contrast and Tab-order pass in the live app pending. |

### First-pass command log (Linux, 2026-12-25)

```text
$ npm run check:links
✓ release links consistent at v0.8.13

$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 70 passed; 0 failed (lib) + 3 passed; 0 failed (opencode helper tests)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished

$ npm --prefix frontend-upgrade test
tests 100 / pass 100 / fail 0

$ npm --prefix frontend-upgrade run build
✓ built

$ python3 evals/run_evals.py self-check
self-check: 6/6 task(s) valid

$ node automations/smoke-check.mjs
summary: 1 pass, 0 fail, 5 skip (server checks skipped because the app was not running)
```

## Manual sweep checklist (all OS)

Use a fresh packaged build from the release tag and record each row in the template below.

1. **Install / launch:** install the OS package; launch from the desktop entry; confirm the window opens and shows the release version.
2. **Workspace switching:** switch between Company and Personal; confirm each screen shows workspace-scoped data and no stale state.
3. **Relay chat:** start relay if needed; send a message; confirm it appears and a live event updates; verify a second workspace does not see the room/messages.
4. **Governor:** trip a breaker / check budget status / verify CLI status labels; confirm recovery after cooldown.
5. **Evals:** run the eval suite from the Evals screen; confirm history updates and compare view renders.
6. **Checkpoints:** save a checkpoint, leave an untracked file colliding with a snapshot path, attempt restore, confirm the restore aborts and the untracked file is preserved.
7. **Vault:** add, reveal, and delete a test secret; confirm nothing leaks to logs/plaintext files.
8. **Light/dark + keyboard:** toggle theme; tab through navigation, modals, and forms; confirm focus is visible and shortcuts/palette work.

## Results template

Copy this table per OS/release when running the manual pass:

| Area | Linux | Windows | macOS | Notes / evidence |
| --- | --- | --- | --- | --- |
| Install / launch | | | | |
| Workspace switching | | | | |
| Relay chat (send/live/isolation) | | | | |
| Governor (breakers/budget/CLIs) | | | | |
| Evals | | | | |
| Checkpoints (untracked guard) | | | | |
| Vault | | | | |
| Light/dark keyboard navigation | | | | |

**Sign-off:** all rows PASS (or explicitly accepted with issue links) before tagging the release.

## Wave 2/3 live verification \u2014 Windows (v0.8.14, 2026-12-25, @hsaif2208-a11y)

Ran `automations/qa-wave-verification.mjs` against the debug app via CDP (Issues #194, #199,
#186, #181, plus Saif slices of #112/#115): **52/54 PASS**. Full evidence:
`automations/evidence/issue194-199-186-181-qa-wave.json`, narrative in
`automations/QA-WAVE-VERIFICATION.md`. `cargo test` 142+3 passed, clippy clean.

| Area | Windows result |
| --- | --- |
| Scheduler parse/next-run/due-advance (#194/#199) | PASS (14 checks; weekdays Fri->Mon 08:30 UTC, weekly +7d exact boundary) |
| BM25 reflection ranking + domain filter (#194) | PASS |
| Webhook -> job label filtering/priorities (#194) | PASS (unlabeled null, kova-auto 80, +bug 20, override honored) |
| LSP diagnostics rustc+tsc (#186) | PASS after fix (see QA wave report: verbatim-path + npx shim bugs) |
| Workspace bundle export/tamper (#186/#117 Saif slice) | PASS (6/6 tamper shapes rejected dry-run, no secret-like values in export) |
| Self-writing skills draft/write (#181) | PASS (agentskills frontmatter, overwrite refused) |
| ox_outline cache + benchmarks (#199) | PASS (2nd call cached 5/5; 91.9-97.7% byte savings; evals_benchmark_context ~151ms cold / ~79-97ms warm, trim 90.54%) |
| Offline -> reconnect (#112 Saif slice) | PASS no-stuck-UI + reconnect; FAIL explicit alert/retry UI (Rahat slice) |
| Palette keyboard-only (#115 Saif slice) | PASS Ctrl+K/type/Enter; FAIL quick-actions feature (Turjo/Rahat/Ahnaf slices, not yet built) |
| Linux / macOS | NOT RUN — no host available (tracked in #103) |

## Epic completion verification — Linux (`v0.8.14`, base `626f61c86`, 2026-12-25)

Automated/CLI pass for `#100`–`#104` and `#110` on branch `feat/epics-completion-100-110`. Live desktop GUI interaction checks, Windows packaged installer rerun, and macOS checks remain honestly marked `NOT RUN` (Windows Wave 2/3 live CDP QA `52/54` was recorded above by `@hsaif2208-a11y` in PRs `#210`, `#218`, and `#221`).

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Release consistency | `npm run check:links` + `npm audit` (root, `frontend-upgrade`, `relay`) | **PASS** | NOT RUN | NOT RUN | `✓ release links consistent at v0.8.14`; `0/0/0` npm vulnerabilities across all 3 packages. |
| Rust test & lint | `cargo test` + `cargo clippy --all-targets --no-deps -- -D warnings` | **PASS** | NOT RUN | NOT RUN | `156 passed; 0 failed` (lib) + `3 passed; 0 failed` (`ox-ctx`); `0` clippy warnings. |
| Frontend tests & build | `npm --prefix frontend-upgrade test` + `npm --prefix frontend-upgrade run build` | **PASS** | NOT RUN | NOT RUN | `183/183` passing (`0` fail); `tsc --noEmit && vite build` built in `5.24s`. |
| Swarm replay & zoom (#100) | Deterministic `seq` sorting + zoom clamp (`SWARM_ZOOM_LEVELS`) | **PASS** (tests) | NOT RUN | NOT RUN | Covered by `swarmGraph.test.mjs` and `events::origin_matrix_tests`. Live GUI click-through pending. |
| Cost flamegraph & runaway traces (#101) | Clickable drill-down + Rust/Python trace parity (`normal_session`, `runaway_loop`) | **PASS** (tests/CLI) | NOT RUN | NOT RUN | `verify_usage_traces.py`: `2/2 PASS`; Rust `committed_eval_traces_match_rust_runaway_detector` passed. |
| Relay envelope gate (#102) | Shape/marker checks, FIFO nonce replay cache, sliding-window rate limiter | **PASS** (tests) | NOT RUN | NOT RUN | Non-crypto admission gate (`relay_forward_envelope`); wire AEAD crypto remains pending standard-crate integration. |
| Self-healing BM25 parity (#104) | Python + Rust parity against `evals/reflection_cases.json` | **PASS** (tests/CLI) | NOT RUN | NOT RUN | `run_reflection_benchmark.py`: `10/10` (`100.0%` vs `0/10` baseline); Rust `bm25_hits_10_of_10_committed_reflection_benchmark_cases` passed. |
| Evals self-check | `python3 evals/run_evals.py self-check` | **PASS** | NOT RUN | NOT RUN | `6/6 task(s) valid`. |
| Live HTTP smoke | `node automations/smoke-check.mjs` | **NOT RUN** (app stopped) | PASS (earlier wave, see above) | NOT RUN | `0 pass, 0 fail, 6 skip` (app and `ox-ctx` not running on default worktree paths during CLI pass). |
| Packaged GUI launch | Clean installer launch, theme/keyboard manual sweep | **NOT RUN** | NOT RUN | NOT RUN | Pending packaged release QA host (do not tag `v0.9.0` — held). |

### Command log (Linux, `feat/epics-completion-100-110`, 2026-12-25)

```text
$ npm --prefix frontend-upgrade test
tests 183 / pass 183 / fail 0 / skipped 0

$ npm --prefix frontend-upgrade run build
✓ built in 5.24s

$ python3 evals/run_evals.py self-check
self-check: 6/6 task(s) valid

$ python3 evals/traces/verify_usage_traces.py
Result: PASS (2/2 traces matched expected alerts).

$ python3 evals/run_reflection_benchmark.py
- No-reflection baseline recall@1: 0/10 (0.0%)
- BM25 reflection recall@1: 10/10 (100.0%)

$ npm run check:links
✓ release links consistent at v0.8.14

$ npm audit (root / frontend-upgrade / relay)
{'info': 0, 'low': 0, 'moderate': 0, 'high': 0, 'critical': 0, 'total': 0}  (all 3 packages)

$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 156 passed; 0 failed (lib) + 3 passed; 0 failed (ox-ctx)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished (0 warnings)

$ node automations/smoke-check.mjs
summary: 0 pass, 0 fail, 6 skip
```

## v0.8.15 Release Candidate & Launch Readiness (`#103`, 2026-12-26)

Evidence: `automations/evidence/v0.8.15-launch-readiness.json`, GitHub Release [`v0.8.15`](https://github.com/Ahnaf-Code55/KOVA-AGENT/releases/tag/v0.8.15) (tagged `fe2f78c26`).

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Release installers | `.github/workflows/release.yml` (`51819893153`) + `check:links -- --live` | **PASS** (`.AppImage`, `.deb`, `.rpm`) | **PASS** (`x64-setup.exe`, `.msi`) | **PASS** (`aarch64.dmg` build + HTTP 200) | **6/6 live installers `HTTP 200`** (unsigned; Apple Silicon only). |
| Launch-readiness gates | `node automations/launch-readiness-check.mjs` | **PASS** (`5/5`) | NOT RUN | NOT RUN | Links, evals `6/6`, usage traces `2/2`, BM25 `10/10`, frontend security guards. |
| Dependency audit | `npm audit` (root, `frontend-upgrade`, `relay`) | **PASS** (`0/0/0`) | — | — | Zero info/low/moderate/high/critical advisories across all 3 lockfiles. |
| Rust & Windows CI | PRs `#241`, `#242`, `#244`, `#245` | **PASS** | **PASS** | NOT RUN | Both `cargo-check (ubuntu-latest)` and `cargo-check (windows-latest)` green on `main`. |
| Manual GUI sweep & `v1.0` sign-off | Packaged desktop launch/theme/keyboard + 4 teammate `GO` comments | **PENDING** | **PASS** (prior Saif wave `52/54`, `GO` posted) | **PENDING** | `v1.0` tag remains held until all 4 teammates sign `GO — <OS> @ <commit>`. |

## v0.9.0 (v2 hotfix) verification — Linux automated pass (`4036a624e`, 2026-12-27)

Linux automated/CLI verification for `#267`. Packaged installer smoke, live Windows GUI checks, and
manual desktop interactions were not available on this host and are marked `NOT RUN` — do not treat
this section as release sign-off.

| Area | Check | Linux | Windows | Notes |
| --- | --- | --- | --- | --- |
| Rust tests & lint | `cargo test` + `cargo clippy --all-targets --no-deps -- -D warnings` | **PASS** | NOT RUN (CI covers `cargo-check`) | `267 passed; 0 failed` (lib) + `3 passed` (`ox-ctx`); clippy clean. Includes #273 fallback/browser-discovery tests and #278 incomplete-stream fixtures. |
| Frontend tests & build | `npm --prefix frontend-upgrade test` + `run build` | **PASS** | NOT RUN | `321 passed; 0 failed`; `tsc --noEmit && vite build` succeeded. |
| Missing API key / breaker | Fast actionable error, **Open Settings** routes to Vault/Models, breaker not tripped | NOT RUN (live GUI) | NOT RUN | Covered by unit tests; live click-through pending desktop QA host. |
| `@web` DuckDuckGo HTTP 202 | Fallback to Wikipedia/GitHub (or Brave/Tavily/Exa with key) and loop brake | **PASS** (unit fixtures) | NOT RUN | #273: parser/fallback tests pass; loop brake stops immediately when all backends fail. Live `@web` turn pending. |
| Inline **Reset breaker & retry** | Works on an open breaker | NOT RUN (live GUI) | NOT RUN | Pending desktop QA host. |
| Chromium Companion | Loads in Chrome/Edge, Live control off, 401 pauses polling, `dom_action` miss returns `ok:false`, pairing badge | NOT RUN | NOT RUN | Pending browser/desktop QA host. |
| `/compact`, mid-thread edit/revert, Governor Smart Model Router | Load/save cleanly | NOT RUN (live GUI) | NOT RUN | Governor preview screenshots captured in #269; live Tauri IPC pending. |
| Packaged installers | Clean launch, Vault save, chat turn, shutdown | NOT RUN | NOT RUN | Pending packaged release QA host; `v0.9.0` tag remains held. |

### Command log (Linux, `origin/main` + #273/#278 branches, 2026-12-27)

```text
$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 267 passed; 0 failed (lib) + 3 passed; 0 failed (ox-ctx)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished (0 warnings)

$ npm --prefix frontend-upgrade test
tests 321 / pass 321 / fail 0

$ npm --prefix frontend-upgrade run build
✓ built in 10.71s
```

## v0.9.2 Windows installer smoke (`#295`, 2026-12-27, @hsaif2208-a11y)

Installer smoke of the `v0.9.2` GitHub release (`tag 189d737`, published 2026-12-26) on
Windows 11 Home 10.0.26300 x64, non-elevated user session, fresh app data (existing
`%LOCALAPPDATA%\kova-agent` + WebView2 data backed up, first-run tested clean, then restored).
Evidence: `automations/evidence/issue295-windows-installer-smoke.json`,
screenshots `automations/evidence/issue295-installed-launch.png` and
`automations/evidence/issue295-chat-turn-ui.png`.

| Area | Check | Windows | Notes |
| --- | --- | --- | --- |
| Release assets | `KOVA.AGENT_0.9.1_x64-setup.exe` / `KOVA.AGENT_0.9.1_x64_en-US.msi` | **DOWNLOADED** | Both unsigned (`NotSigned`). SHA-256 `8DD98F6C…2248BB` (`.exe`) and `ACF3B251…34840D` (`.msi`). **Finding:** v0.9.2 was tagged while `tauri.conf.json` / `Cargo.toml` still say `0.9.1`, so assets, Add/Remove Programs (`DisplayVersion`) and `app_info.version` all report **0.9.1** — filed as **#305**. |
| NSIS install (`.exe`) | Silent install `/S`, shortcut, registry, uninstall `/S` | **PASS** | Exit 0 → `%LOCALAPPDATA%\KOVA AGENT` (3 files), Start-menu shortcut, uninstall entry. Uninstall exit 0 → dir/shortcut/registry removed. Installed binary PE subsystem = **2 (GUI)**, not console. |
| MSI install (`.msi`) | Silent per-machine `/qn` | **BLOCKED** (needs elevation) | Exit **1603**: per-machine MSI requires elevation; non-elevated silent run logs `MSI_LUA: Installation UI level is silent, no credential elevation is possible`. Expected, not a defect. |
| MSI install per-user | `/qn ALLUSERS=2 MSIINSTALLPERUSER=1` | **PASS** | Exit 0 → `%LOCALAPPDATA%\KOVA AGENT`; launched (`KOVA WORK` window, responding); `msiexec /x {A931B89B-…} /qn` exit 0, removed cleanly. |
| Clean first launch | Fresh app data, packaged `http://tauri.localhost/`, window, no crash | **PASS** | Window class `Tauri Window`, title `KOVA WORK`, `app_info` = `KOVA AGENT 0.9.1 / rust-tauri-v2 / windows / x86_64`. Fresh DBs + WebView2 data created. No Application event-log crashes. Cold first-run window observed within the 12 s watch window. |
| Console window on first run | Visible console-class windows during launch | **PASS** (launch) | 0 console windows during first launch and warm relaunch. **Regression found on non-launch spawn paths** — see below. |
| Vault save | `secrets_set` → `secrets_list` → `secrets_delete` via live IPC | **PASS** | `storage: file-vault`, `%APPDATA%\kova-agent\secrets.vault.json`; list shows name without value; delete removes it. Test secret removed afterwards. |
| Chat turn (no credentials) | Composer send + `engine_run_start` | **PASS** (error path) / **BLOCKED** (live turn) | UI shows actionable `Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. Add it in Settings → Secret vault or switch models. Open Settings` with no crash/hang; IPC returns the analogous `openai_api_key` error. Live model turn **BLOCKED** — no provider keys on a clean host (no fabricated output). |
| Clean shutdown | `WM_CLOSE` → process exit, orphan WebView2, crash log | **PASS** | Warm launch window in **0.31 s**; exit code **0** in **0.12 s** after close; 0 KOVA-tied `msedgewebview2` leftovers; 0 crash events. |
| DeskDive discovery on v0.9.2 | Per-user install at `%LOCALAPPDATA%\DeskDive\bin` | **FAIL on v0.9.2** (fixed on main) | v0.9.2 is PATH-only → reports `installed: false` even though DeskDive works. Already fixed on `main` by #292 (`deskdive_in_local_appdata` fallback); not re-filed. |
| Console flash on spawn paths | `desktop_control_status` (doctor) and `harness_lsp_diagnostics` (ruff) | **FAIL — regression** | `desktop.rs` and `lsp_diag.rs` spawn console-subsystem children without `util::no_window` (`CREATE_NO_WINDOW`): 4 doctor calls → 4 visible `CASCADIA_HOSTING_WINDOW_CLASS` Terminal windows; 2 LSP calls → 2 windows. Baseline (no spawn) → 0. Other unwrapped sites: `lsp_diag.rs` cargo/node/npx/pyright, `harness.rs` powershell/rundll32, `governor.rs` probe. Filed as **#304**. |
| OpenCode provider | Provider discovery, authentication, and a live turn | **NOT RUN** | No authorized OpenCode account/session was available on the Windows QA host, so live discovery and chat were not fabricated. Verify `opencode` discovery and a one-turn smoke after signing in; provider contract tests cover the non-interactive CLI fallback. |

### Command log (Windows, v0.9.2 release, 2026-12-27)

```text
$ gh release download v0.9.2 --pattern "*.exe" --pattern "*.msi"
KOVA.AGENT_0.9.1_x64-setup.exe        4604447 bytes   NotSigned
KOVA.AGENT_0.9.1_x64_en-US.msi        6545408 bytes   NotSigned

$ KOVA.AGENT_0.9.1_x64-setup.exe /S        -> exit 0
  installed: %LOCALAPPDATA%\KOVA AGENT\{kova-agent.exe, ox-ctx.exe, uninstall.exe}
  DisplayVersion 0.9.1 | PE subsystem 2 (GUI) | Start-menu shortcut created

$ kova-agent.exe  (clean %LOCALAPPDATA% data; CDP :9345)
  url = http://tauri.localhost/
  app_info = {"name":"KOVA AGENT","version":"0.9.1","runtime":"rust-tauri-v2","os":"windows","arch":"x86_64"}
  window = Tauri Window "KOVA WORK" | consoleFlash = [] | crash events = 0
  secrets_set/file-vault ok | list has name, leaks value = false | delete ok
  UI chat sent -> toast: Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. ...
  engine_run_start -> Missing Vault API key 'openai_api_key' for 'openai-api'. ...

$ WM_CLOSE -> exit code 0 in 0.12 s | orphaned KOVA WebView2 = 0 | crash events = 0

$ uninstall.exe /S                         -> exit 0, dir/shortcut/registry removed

$ msiexec /i KOVA.AGENT_0.9.1_x64_en-US.msi /qn          -> 1603 (needs elevation)
$ msiexec /i KOVA.AGENT_0.9.1_x64_en-US.msi /qn ALLUSERS=2 MSIINSTALLPERUSER=1 -> exit 0
$ msiexec /x {A931B89B-91A3-440E-98CD-C21C541772D8} /qn  -> exit 0, removed cleanly

# console-flash probe (visible CASCADIA_HOSTING_WINDOW_CLASS windows)
baseline, deskdive not on PATH + 4x desktop_control_status -> 0
deskdive on PATH + 4x desktop_control_status              -> 4 Terminal windows
ruff on PATH + 2x harness_lsp_diagnostics                 -> 2 Windows Terminal windows
```

**Result: CONDITIONAL PASS** — NSIS/MSI (per-user) install, clean first launch, Vault save, chat-turn
error path and clean shutdown all pass; live model turn blocked on missing credentials; two focused
regression issues filed: **#304** (console flash on unwrapped spawns) and **#305** (v0.9.2 installer version mislabel).

## Chromium Companion extension smoke (`#296`, 2026-12-27, @hsaif2208-a11y)

Smoke of the unpacked MV3 **KOVA WORK Companion v0.2.0** extension (`browser-extension/`, id
`hgfmnjkgdppiibjbjeahlakfcchnigdb`) on Windows 11 Home 10.0.26300 x64. Branded Google Chrome
159.0.8154.113 ignored `--load-extension` from the CLI (Chrome 137+ restriction; only Chrome for
Testing/Chromium or manual *Load unpacked* work), so the live run was on **Microsoft Edge
159.0.4402.78** (Chromium); manual *Load unpacked* on Chrome is expected to work but was not
automated. Automation harness: `automations/browser-extension-smoke.mjs` (single-file CDP +
in-process mock loopback daemon on `127.0.0.1:48199`). Evidence:
`automations/evidence/issue296-extension-smoke.json` → **5/5 PASS** (`result: PASS`), pairing/UI
evidence `automations/evidence/issue296-pairing-ui.json`, screenshots
`automations/evidence/issue296-extensions-loaded.png`,
`automations/evidence/issue296-sidepanel-defaults.png` and
`automations/evidence/issue296-settings-daemon-connected.png`.

| Area | Check | Windows | Notes |
| --- | --- | --- | --- |
| Load unpacked | `edge://extensions` card, state, manifest/runtime errors, disable reasons, install warnings | **PASS** | State `ENABLED`, `manifestErrors: []`, `runtimeErrors: []`, all `disableReasons` false, `installWarnings: []`. Screenshot `issue296-extensions-loaded.png` (card, enabled toggle, no Errors button). |
| Live control default off | Fresh storage, side panel default state | **PASS** | Fresh `local {}` / `session {}`; side panel checkbox unchecked; default daemon URL `http://127.0.0.1:48129`; token empty; side panel copy reads "Live control defaults off for safety until enabled." Screenshot `issue296-sidepanel-defaults.png`. |
| No polling without Live control | Token set + `liveControl: false` over a 4 s window | **PASS** | **0** `/v1/extension/poll` requests reached the mock daemon. |
| HTTP 401 pauses polling | Mock daemon returns 401; watch 9 s for retries | **PASS** | **1** poll request in 9 s (no retry storm); `pollStatus = {state: "paused_auth", status: 401, message: "Polling paused (HTTP 401). Update bearer token or settings to resume."}`; `lastError` set; polling stays paused. |
| `dom_action` | Miss, click and fill responses | **PASS** | Miss `#does-not-exist` → `{ok:false, result:{ok:false, error:"No element matches #does-not-exist"}, error:"No element matches #does-not-exist"}`. Click `#present-btn` → `{ok:true, tag:"button"}`, page counter incremented; fill `#name` = `kova-smoke` → `{ok:true}`. |
| Settings → Daemon pairing / connected dot | Live KOVA app + extension side panel pairing flow | **PASS** | Live KOVA app (local release build from commit `8e7a00f` + Vite dev server; `browser-extension/` unchanged on main). Settings → Local servers → "Agent daemon (HTTP)": **Start** starts the daemon on `http://127.0.0.1:48129`; **"Copy extension pairing"** copies `{"daemonUrl","token"}` (64-char in-memory token; notice "Copied daemon pairing config (port 48129)"). Before pairing the row shows **"Browser extension: Not connected"** (`sp-status-tag--off`). After applying the pairing (daemonUrl + token in `chrome.storage.session`, Live control enabled) the extension poll reports `connected` and the panel shows **"Companion connected"** (`sp-status-tag--ok`), with "Copy token" / "Copy extension pairing" buttons visible. Screenshot `issue296-settings-daemon-connected.png`. |

### Command log (Windows, Edge 159 + live KOVA app at `8e7a00f`, 2026-12-27)

```text
# branded Chrome 159.0.8154.113 ignored --load-extension from the CLI (Chrome 137+ restriction)
$ msedge.exe --load-extension=<repo>\browser-extension --disable-extensions-except=<repo>\browser-extension \
    --remote-debugging-port=9354 --user-data-dir=<fresh profile>
  extension hgfmnjkgdppiibjbjeahlakfcchnigdb = KOVA WORK Companion 0.2.0, state ENABLED
  manifestErrors [] | runtimeErrors [] | installWarnings []

$ node automations/browser-extension-smoke.mjs automations/evidence/issue296-extension-smoke.json
  5/5 PASS (load, defaults, noPollWithoutLiveControl, auth401Pause, domAction) | result: PASS

# pairing flow (live KOVA app: commit 8e7a00f release build + Vite dev server 127.0.0.1:5173)
Settings -> Local servers -> Agent daemon (HTTP) -> Start           -> daemon on http://127.0.0.1:48129
  before pairing: "Browser extension: Not connected" (sp-status-tag--off)
  Copy extension pairing -> {"daemonUrl","token"} (64-char token, not recorded)
  notice: "Copied daemon pairing config (port 48129)"
  extension storage.session: daemonUrl + token, liveControl = true -> Refresh
  extension poll state = connected | panel "Companion connected" (sp-status-tag--ok)
  buttons visible: Copy token, Copy extension pairing
```

**Result: PASS (5/5 automated checks + live daemon pairing/connected dot verified)** — no regressions
filed for #296 scope; live model chat through the extension side panel was not part of this scope.

## Linux targeted QA, 2026-12-27 (main 51c7d81)

| Issue | Verified locally | Remaining |
| --- | --- | --- |
| #332 | PARTIAL (Linux automated): Rust tests cover Doctor report structure, sandbox, dry-run edits/patches, fuzzy and stale-read guards, BM25, symbols, outlines, Git filtering, worktree lifecycle and checkpoint preview. Frontend source assertions check status-panel labels, IPC names and dialog references. | Live desktop clicks and IPC results for Doctor, runtime controls, MCP eviction, memories and checkpoint restore remain unverified. Verify the subagent worktree flow end to end and macOS/Windows behavior on their hosts. |
| #319 | SQLite session rename, deep search, Markdown export including steer, and deletion passed. The session test reopens the database after rename and deletion. Background start/log/stop lifecycle and session UI wiring tests passed. | Full app restart and the background list/stop-all UI flow remain unverified. |
| #314 | Rust permission gating, mid-run steer, ask-user callback, pure-Rust preview serving and SSE loopback tests passed. Targeted frontend routing, session, shortcut and provider tests passed. | Desktop approval shortcuts, browser auto-open, live SSE on kilo-auto/free, and Codex/Claude subscription runs need live verification. Windows installer and Linux AppImage smoke remain outstanding. |
| #297 | OpenCode catalog/session contract and loopback SSE/HTTP error tests passed. Previous Windows partial results are recorded on the issue. | Successful paid Zen/Go, free CLI quota/reset and real-provider cancellation require an authorized account on Windows. No credentials were used for this run. |

The sandbox execution test can return early when the host prohibits namespaces. A separate `bwrap --ro-bind / / -- true` probe succeeded on this host. Rust checks used `cargo test --lib --no-default-features` with targeted test names. Frontend checks used `node --test` on engineRouting, sessionIpc, sessionHistory, bgProcesses, shortcuts, providers and modelIdentity tests.

## Consolidated Linux verification pass (`14e12fb75` + PR branch, 2026-12-28)

Full automated suite executed on Linux (`feat/close-open-issues-verification`) covering all 7 remaining open issues (`#292`, `#297`, `#312`, `#314`, `#319`, `#331`, `#332`). Live Windows-only, authorized paid-provider, and native desktop GUI checks remain honestly marked as remaining.

| Issue | Automated (Linux) | Remaining (needs live host / credentials) |
| --- | --- | --- |
| #292 | **PASS** — unmounted `mcp__deskdive__screenshot` returns clear `Unknown tool` error; `deskdive_run_status_tracks_mounted_tool_definitions` passes. | **DONE (#490, 2026-01-02)** — live read-only `desktop_observe` through KOVA's MCP store, one approved fixture action and session stop verified on Windows; see `docs/DESKTOP-CONTROL.md` Issue #490 + `automations/evidence/issue490-desktop-verification.json`. |
| #297 | **PASS** — free-tier guard skips breaker trips on quota/402; OpenCode catalog/SSE contract tests pass. | Live paid Zen/Go, Windows CLI quota/reset, and cancellation (`@hsaif2208-a11y`). |
| #312 | **PASS** — catalog parsing, auth-header handling, and provider error hint tests pass. | Live authorized model catalog/auth verification across added API providers (`@TRahman2414`). |
| #314 | **PASS** — permission modes, steering, `ask_user`, pure-Rust `start_preview`, and SSE loopback tests pass. | Native desktop shortcuts, browser auto-open, subscription runs, and installer smoke (`@hsaif2208-a11y`). |
| #319 | **PASS** — SQLite session CRUD/export/reopen, stale-read guard, and `bg_stop_all_cleans_up_running_process` pass. | Full desktop restart and interactive background list/stop-all UI click-through (`@hsaif2208-a11y`). |
| #331 | **PASS** — `model_harness_profile_covers_all_four_families_and_error_hints`, `effective_turn_tool_cap`, and `parse_tool_args_json` repair tests pass. | Live tool-calling tuning across Claude/Codex/Gemini/OpenRouter subscriptions (`@TRahman2414`). |
| #332 | **PASS** — Doctor report, OS sandbox (`bwrap` + Seatbelt + Windows Job Object policy), worktree batch/diff/merge/list, BM25/symbol search, dry-run edit/patch, and checkpoint restore preview tests pass. | Native desktop clicks on macOS/Windows hosts (`@hsaif2208-a11y`). |

## v0.9.6 installer & coding-run smoke (`#358`, 2026-12-28, @hsaif2208-a11y)

Fresh-install and coding-run smoke of the `v0.9.6` GitHub release (tag `2f7ed4626e39`, published
2026-12-27T14:50:43Z). Evidence: `automations/evidence/issue358-v0.9.6-installer-smoke.json`,
screenshot `automations/evidence/issue358-windows-launch.png`.

Windows host: Windows 11 Home 10.0.26300 x64, non-elevated user session. Existing app data was
backed up and removed before install (clean first run); the release was uninstalled afterwards and
the backed-up app data restored. Linux host: **none** on this QA box (WSL not installed, no Docker,
no Linux runner), so the AppImage has static checks only.

| Area | Check | Windows `.exe` | Linux `.AppImage` | Notes |
| --- | --- | --- | --- | --- |
| Release assets | Download, size, SHA-256 vs GitHub digest, version metadata | **PASS** | **PASS (static)** | `.exe` 6,419,317 bytes, SHA-256 `CC272660...F5A4` (matches release digest), `NotSigned`, FileVersion/ProductVersion **0.9.6**. AppImage 87,120,376 bytes, SHA-256 `A11F0697...6E9F` (matches release digest). Tag files (`tauri.conf.json`, `Cargo.toml`, `package.json`) are 0.9.6 - the v0.9.2 version-label defect (#305) is not present. |
| Install | Silent fresh install, files, shortcuts, registry | **PASS** | **BLOCKED** | NSIS `/S` exit 0 -> `%LOCALAPPDATA%\KOVA AGENT` (`kova-agent.exe` 21,847,552 B, `ox-ctx.exe`, `uninstall.exe`), Start-menu + desktop shortcuts, uninstall entry DisplayVersion **0.9.6**, PE subsystem 2 (GUI). AppImage live install not run - no Linux host. |
| Clean first launch | Fresh app data, packaged URL, window, app_info | **PASS** | **BLOCKED** | Window `Tauri Window` "KOVA WORK" observed in **0.36 s** cold; URL `http://tauri.localhost/` (packaged assets, not dev server); `app_info` = `KOVA AGENT 0.9.6 / rust-tauri-v2 / windows / x86_64`; fresh SQLite DBs and WebView2 data created. 0 console-class windows during launch; 0 Application-log crash events. |
| Vault round trip | `secrets_set` -> `secrets_list` -> `secrets_delete` | **PASS** | **NOT RUN** | `storage: file-vault`; list shows name only, no value leak; secret absent after delete. Test secret removed. |
| Basic coding run | Engine loop + `write_file` tool + file on disk | **PASS** (loopback mock) | **BLOCKED** | No cloud provider credentials exist on this clean host, so a live cloud model turn is **BLOCKED**. Instead the packaged app ran its real engine against a loopback OpenAI-compatible mock (`qa358-mock`, 127.0.0.1:48058): turn 1 streamed a `write_file` call for `smoke-hello.txt`, the engine wrote 36 bytes (no approval prompt, bypass mode), turn 2 returned the final answer. Run `completed`, 2 turns, 189 ms; file content `Hello from KOVA v0.9.6 coding smoke` verified on disk. Custom provider, test key and trusted repo removed afterwards. |
| Missing-credential path | `engine_run_start` with `openrouter-api`, empty vault | **PASS** (error path) | **NOT RUN** | Rejected with `Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. Add it in Settings -> Secret vault or switch models.` No crash; live cloud model turn remains BLOCKED (no credentials, nothing fabricated). |
| Clean shutdown | `WM_CLOSE` -> exit, orphan WebView2, crash log | **PASS** | **NOT RUN** | Exit code **0** in **0.31 s** after close; 0 KOVA-tied `msedgewebview2` leftovers; 0 crash events. |
| Uninstall | Silent uninstall `/S` | **PASS** | **NOT RUN** | Exit 0; install dir, Start-menu + desktop shortcuts and registry entry removed; app data preserved (fresh-run data then removed, original backup restored). |

**Result: Windows `.exe` PASS** (fresh install, clean launch, Vault, loopback-mock coding run,
missing-credential error path, clean shutdown, uninstall); live cloud model turn **BLOCKED** (no
provider credentials on host). **Linux `.AppImage` BLOCKED** - static download/checksum/format
verification only (ELF64 x86-64 AppImage type 2, squashfs 4.0/zstd, 531 inodes); live
install/launch/coding-run rows need a Linux host and are **not** marked PASS.

### Command log (Windows, v0.9.6 release, 2026-12-28)

```text
$ gh release download v0.9.6 --pattern "KOVA.AGENT_0.9.6_x64-setup.exe" --pattern "KOVA.AGENT_0.9.6_amd64.AppImage"
KOVA.AGENT_0.9.6_x64-setup.exe    6419317 bytes   sha256 CC272660...F5A4   NotSigned   FileVersion 0.9.6
KOVA.AGENT_0.9.6_amd64.AppImage  87120376 bytes   sha256 A11F0697...6E9F

$ KOVA.AGENT_0.9.6_x64-setup.exe /S        -> exit 0
  installed: %LOCALAPPDATA%\KOVA AGENT\{kova-agent.exe (21847552 B), ox-ctx.exe (1291264 B), uninstall.exe (81020 B)}
  DisplayVersion 0.9.6 | PE subsystem 2 (GUI) | Start-menu + desktop shortcuts created

$ kova-agent.exe  (fresh app data; CDP :9358, loopback mock :48058)
  window Tauri Window "KOVA WORK" in 0.36 s | url http://tauri.localhost/
  app_info = {"name":"KOVA AGENT","version":"0.9.6","runtime":"rust-tauri-v2","os":"windows","arch":"x86_64"}
  consoleFlash = [] | crash events = 0
  secrets_set/list/delete -> PASS (file-vault, no value leak)
  engine_run_start openrouter-api (empty vault) -> Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. ...
  loopback mock provider + trusted scratch repo:
    POST /v1/chat/completions (turn 1) -> streamed write_file smoke-hello.txt
    tool result "Wrote 36 bytes (1 lines) to smoke-hello.txt"
    POST /v1/chat/completions (turn 2, tool result present) -> final text
    run status completed | turns 2 | 189 ms | file content verified on disk
  cleanup: custom provider, test key, trusted repo removed (vault empty)

$ WM_CLOSE -> exit code 0 in 0.31 s | orphaned KOVA WebView2 = 0 | crash events = 0
$ uninstall.exe /S -> exit 0, install dir/shortcuts/registry removed; original app data restored

# Linux AppImage (static inspection only; not executed on this Windows host)
ELF64 x86-64 ET_DYN | AppImage magic AI\x02 (type 2) | squashfs 4.0 (zstd) at offset 944632, 531 inodes, 86174699 bytes
```

## `/` prompt/nav, `@` mentions & `e2e-smoke` smoke (`#361`, 2026-12-28, @hsaif2208-a11y)

Live smoke of the new `/` slash menu, `@` context mentions and `scripts/e2e-smoke.mjs` on
`origin/main` `6e97451` (`feat(ui): wire Repo Map, Symbol Search & Call Graph in ContextExplorer (#384) (#397)`),
app version `0.9.7`. Evidence: `automations/evidence/issue361-prompt-nav-smoke.json`; screenshots
`automations/evidence/issue361-{slash-root,at-repo-files,at-run-reply,connect-modal,palette}.png`;
PR before/after `issue361-pr-before.png` / `issue361-pr-after.png`.

Host: Windows 11 Home 10.0.26300 x64, Node 24.20.0. Harness: release `kova-agent.exe` rebuilt from
`6e97451` (17,894,912 B) plus freshly built `frontend-upgrade/dist`; driven over WebView2 CDP
(`--remote-debugging-port=9361`) in the real Tauri window (IPC/invoke work; `app_info` = `KOVA AGENT`
0.9.7 / `rust-tauri-v2`). `Cargo.toml` has no `tauri/custom-protocol` feature, so the plain
`cargo build --release` binary loads the configured `devUrl`; `dist` was served on
`http://127.0.0.1:5173` by a local static server for the run. App data
(`%APPDATA%\kova-agent`, `%LOCALAPPDATA%\kova-agent`, `%LOCALAPPDATA%\com.oqvian.kova-agent`,
`~/.kova-agent`) was backed up before launch and restored byte-for-byte after shutdown. Model turns
used a loopback OpenAI-compatible mock (`qa361-mock` / `mock-coder`, 127.0.0.1:48061) because no
cloud provider credentials exist on this host. Scratch trusted repo: `src/App.tsx`, `README.md`,
`Makefile`, `dir with space/Note File.md` (`src/App.tsx` does not exist in KOVA-WORK itself).

| Area | Check | Result | Notes |
| --- | --- | --- | --- |
| `/` menu | Root list, groups, default selection | **PASS** | 75 rows in 3 groups: Claude Code 40, ChatGPT/Codex 9, Navigation 26. First row selected = `/connect`. |
| `/` menu | Type-to-filter, arrow keys, Escape | **PASS** | `/p` -> 5 rows (`/plan` selected; `/pin`, `/permissions`, `/pr`, `/plugins`); `/ca` -> 1 row `/canvas`; Down/Up keep the single match; Esc closes the menu and keeps draft `/ca`. |
| Prompt commands | `/summarize` and `/CODE` with args | **PASS** | `/summarize hello world from qa361` sent `Provide a concise, bulleted summary...\n\nhello world from qa361`; `/CODE add a helper` sent `Write clean, minimal, production-ready code...\n\nadd a helper`; mock replied, reply rendered, draft cleared. All 17 `PROMPT_SLASH_PREFIXES` match 17 prompt rows in `SLASH_COMMANDS`. |
| Prompt commands | Menu pick of `/fix` | **PARTIAL** | Enter on the menu row inserts `/fix ` only (a second Enter is needed); prefix + args typed directly sends in one Enter (F4). |
| Mode commands | `/plan`, `/bypass`, `/ask` | **PASS** | Each prevents send, updates the permission label to Plan / Bypass / Ask and clears the draft. `/bypass` applies with no confirm (F13). |
| Workbench commands | `/diff` `/review` `/browser` `/term` `/kits` `/canvas` `/files` `/computer` | **PASS** | 8/8 clear the draft and open the target: `/diff` and `/review` -> Review (scratch repo is not a git repo, pane shows `fatal: not a git repository`), `/browser` -> Browser, the other five -> Tools workbench (Kits/Terminal/Files/Computer; `/canvas` = Kits). |
| Action commands | `/help` `/search` `/connect` `/connect github` `/clear` `/hidebot` `/new` `/fork` | **PASS** (with F2) | `/help` -> Keyboard shortcuts dialog; `/search` -> palette dialog (Esc closes); `/connect` -> provider dialog with empty filter; `/connect github` -> dialog prefilled `github`; `/clear` clears the draft; `/hidebot` hides the floating bot; `/new` and `/fork` open a blank chat. `/fork` does not branch a thread (F2). |
| Navigation commands | 35 nav commands | **PASS** | 35/35 leave chat, clear the draft and land on the named screen/tab (Operations tabs confirmed via `aria-selected`: `/doctor` Diagnostics, `/permissions` & `/approvals` Governor, `/status` & `/operations` & `/livedashboard` Live, `/governor`, `/evals`, `/checkpoints`, `/audit`, `/diagnostics`, `/context` Dependency graph, ...). `/memory` lands on AI Team, not the Memory browser (F3). |
| `/` edge | Slash token mid-sentence | **FAIL** | `please run /b` + Enter: menu opens with `/bypass` highlighted, Enter switches permissions to Bypass, draft becomes `please run`, 0 model requests (F1). |
| `@` menu | Bare `@` and keyword filters | **PASS** | Bare `@` lists 31 Sources (files, browser, terminal, computer, git, docs, code, web, mcp, kits, skills, plugins, tasks, aiteam, meetings, metrics, file, folder, diff, branch, commit, pr, errors, tests, memory, canvas, search, agent, workspace, symbol, url). `@web` -> `web`; `@git` -> `git`. |
| `@` repo files | `@src/App.t` -> Repo files -> Tab | **PASS** | Scratch repo: `@src/App.t` shows `Repo files: src/App.tsx`; Tab yields `@src/App.tsx ` and closes the menu. Also `@Note` -> `dir with space/Note File.md`, `@Make` -> `Makefile`, `@./src` -> `src/App.tsx`. `@/` shows `No matches for "/"`; bare `@` lists repo files only after a non-empty query (F10). |
| `@` send | Hint expansion on the wire | **PASS** | `@src/App.tsx Summarize this file` -> mock request user message `@src/App.tsx Summarize this file\n\n[Workspace context hints: Read the referenced file 'src/App.tsx' before answering.]`; reply rendered; hint block not shown in the reply/thread UI. `@web @git @docs` -> all three hints on the wire. |
| `@` send | Hint edge cases | **PARTIAL** | Paths with spaces lose the file hint (F5); a trailing period is captured into the path (F6); root files without slash + allow-listed extension and `@aiteam/@meetings/@metrics/@files` give no hint (F7); `+` with an existing draft appends `@web ` with no separator -> `hello@web` (F8). |
| Repo file list | `engine_workspace_files` on the real repo | **PARTIAL** | `repoCwd` `X:\` (KOVA-AGENT), `limit: 400`: 400 files in 33 ms. Arbitrary traversal-order subset: `frontend-upgrade` 245, `src-tauri` 52, `tools` 24, `resources` 23, `relay` 11, `skills` 11, `hires` 10, `scripts` 7 plus root files; no `docs/`, `automations/`, `evals/` entries. Probes: `frontend-upgrade/src/main.tsx` true, `HomeComposer.tsx` true, `promptTokens.ts` true, `scripts/e2e-smoke.mjs` true, `frontend-upgrade/src/components/PromptBar.tsx` false, `src/App.tsx` false (F9). |
| `scripts/e2e-smoke.mjs` | `node scripts/e2e-smoke.mjs` on Windows | **FAIL -> PASS** | Before (main, unfixed): all 8 CLIs `[--]` including `git` (`D:\Git\cmd\git.exe`) and `rg`, because `hasCli()` ran `which` on Windows. After: `where` on win32 / `which` elsewhere -> `git [OK]`, `rg [OK]`; Ollama OFFLINE, LM Studio OFFLINE; env keys `[--]`; exit 0. The script is a probe only: no `/` or `@` checks, always exits 0. |
| Live cloud model | Real provider turn | **BLOCKED** | No cloud provider credentials on this host; every model call went to the loopback mock. No cloud score is claimed. |
| Static audit | Capability filter, floating bot, folder hydration | **INFO** | F11, F12, F14. |
| Tests/build | `npm --prefix frontend-upgrade test`, `run build`, `cargo build --release` | **PASS** | 445/445 frontend tests pass (includes 19/19 prompt token/autocomplete/key-binding tests); `tsc --noEmit && vite build` exit 0; release exe rebuilt from `6e97451`. |

### Broken / UX edge cases (`#361`)

| ID | Severity | Area | Finding | Refs |
| --- | --- | --- | --- | --- |
| F1 | High | `/` menu | A slash token after any whitespace opens the menu and Enter executes the highlighted command instead of sending the prompt: `please run /b` + Enter switched to Bypass permissions, rewrote the draft to `please run` and sent nothing. | `frontend-upgrade/src/promptTokens.ts:20`, `components/PromptBar.tsx:391-394,779-790`, `HomeComposer.tsx:947-959` |
| F2 | Medium | `/fork` | `/fork` ("Start a fresh branched session") maps to the same `new` action as `/new`; it opens a blank thread and does not fork/branch. | `HomeComposer.tsx:93,131,906-907`, `main.tsx:1188` |
| F3 | Medium | `/memory` | `/memory` ("Open workspace memory & learnings") is a nav command to `AI Team`; the Memory browser (`MemoryBrowser`) is never opened. | `HomeComposer.tsx:111`, `main.tsx:238,959,1225` |
| F4 | Medium | Prompt commands | Picking a prompt command from the menu only inserts `/cmd ` and needs a second Enter. Static: a non-prompt command with trailing text (e.g. `/settings hello`) runs the command, then sends the remainder as a prompt. | `components/PromptBar.tsx:726-739`, `promptTokens.ts:94-99`, `HomeComposer.tsx:953-959` |
| F5 | Medium | `@` mentions | Paths with spaces lose the file hint: `Look at @dir with space/Note File.md and summarize` sent only the directory hint (`@dir`), no "Read the referenced file". | `promptTokens.ts:56,124-132` |
| F6 | Low | `@` mentions | A trailing sentence period is captured into the hinted path: `Check @src/App.tsx. please` -> `Read the referenced file 'src/App.tsx.'`. | `promptTokens.ts:125` |
| F7 | Medium | `@` mentions | Root-level files without a slash and allow-listed extension (`@Makefile`) and `@aiteam`, `@meetings`, `@metrics`, `@files` send no hint block at all. | `promptTokens.ts:42-70,125` |
| F8 | Medium | `+` button | With an existing draft, `+` -> pick a source appends at the end with no separator and ignores the caret: `hello` + `web` -> `hello@web `; the mention is not recognized and no hint is added (`hello@web` on the wire). | `components/PromptBar.tsx:431,731-733,755-758`, `promptTokens.ts:44` |
| F9 | Medium | Repo files / `@` | `engine_workspace_files` stops at `limit.clamp(1, 400)` in traversal order and sorts afterwards, so `docs/`, `automations/`, `evals/` and `frontend-upgrade/src/components/PromptBar.tsx` never appear in `@` completions for this repo. | `src-tauri/src/agent_engine.rs:10565-10576`, `HomeComposer.tsx:559` |
| F10 | Low | `@` menu | Bare `@` lists only the 31 sources (repo files need a non-empty query), and `@/` shows `No matches for "/"` while `@./src` works. | `components/PromptBar.tsx:439-447` |
| F11 | Medium | Floating bot / attachments (static) | `FloatingAgent` passes no workbench/mode/new/clear/compact/export/pin/undo/help/search/connect handlers, so those slash commands clear the draft and do nothing there. In any host, non-prompt slash commands are skipped when attachments exist and the command text is sent literally. | `main.tsx:1224`, `FloatingAgent.tsx:40-52`, `HomeComposer.tsx:891-925,953-959` |
| F12 | Low | Capability filter (static) | Only `/kits` is hidden when `capabilities.kits` is false; `/canvas` opens the same tab and `/browser`, `/term`, `/computer`, `/files`, `/diff`, `/review` stay listed regardless of capability flags; `main` silently clamps the workbench to the launcher. | `HomeComposer.tsx:643-645`, `main.tsx:657,1187` |
| F13 | Low | `/bypass` | `/bypass` switches to Bypass permissions immediately with no confirmation. | `HomeComposer.tsx:84,904` |
| F14 | Low | Folder hydration | Saved `kova-last-folder` is compared with `list.includes(saved)` against canonical trusted-repo paths (`\\?\C:\...`); a non-canonical stored path (`C:\...\scratch-repo`) did not hydrate and the chip stayed "Select folder". Saving the canonical path returned by `harness_trusted_repo_add` worked. | `HomeComposer.tsx:399-403`, `KovaWorkRun.tsx:699-702`, `pickFolder.ts:5-15` |

### Command log (`#361`, Windows, `6e97451`, 2026-12-28)

```text
$ node --test frontend-upgrade/test/promptAutocomplete.test.mjs frontend-upgrade/test/promptTokens.test.mjs frontend-upgrade/test/promptKeyBindings.test.mjs  -> 19 pass / 0 fail
$ npm --prefix frontend-upgrade test        -> 445 pass / 0 fail
$ npm --prefix frontend-upgrade run build   -> exit 0 (tsc --noEmit + vite build)
$ cargo build --release (6e97451)           -> kova-agent.exe 17,894,912 B

$ node scripts/e2e-smoke.mjs   (before fix, main)
  CLIs: [--] codex [--] claude [--] gemini [--] opencode [--] git [--] rg [--] bwrap [--] sandbox-exec
  Ollama OFFLINE | LM Studio OFFLINE | env keys [--]        exit 0
$ node scripts/e2e-smoke.mjs   (after fix)
  CLIs: [--] codex [--] claude [--] gemini [--] opencode [OK] git [OK] rg [--] bwrap [--] sandbox-exec
  Ollama OFFLINE | LM Studio OFFLINE | env keys [--]        exit 0

$ kova-agent.exe (6e97451 build + rebuilt dist on 127.0.0.1:5173; CDP :9361; mock :48061; scratch trusted repo)
  app_info = {"name":"KOVA AGENT","version":"0.9.7","runtime":"rust-tauri-v2","os":"windows","arch":"x86_64"}
  `/` root  -> 75 rows: Claude Code 40, ChatGPT/Codex 9, Navigation 26 (selected /connect)
  `/p` -> 5 rows | `/ca` -> 1 row | Esc closes menu, draft `/ca` kept | `/fix` pick -> draft `/fix ` (2nd Enter needed)
  `/plan` `/bypass` `/ask` -> permission label Plan / Bypass / Ask, draft cleared
  `/summarize hello world from qa361` -> mock POST /v1/chat/completions, user prompt = prefix + args
  `/CODE add a helper`               -> mock POST /v1/chat/completions, user prompt = prefix + args
  `please run /b` + Enter            -> menu picks /bypass, permission -> Bypass, draft `please run`, mock calls +0
  workbench: diff review browser term kits canvas files computer -> 8/8 opened, draft cleared
  actions: help -> shortcuts dialog | search -> palette dialog (Esc closes) | connect [github] -> provider dialog
           clear | hidebot | new | fork -> ok (/fork == /new)
  nav sweep: 35/35 left chat + cleared draft + expected marker seen (0 failures)
  `@src/App.t` -> Repo files src/App.tsx; Tab -> `@src/App.tsx `; send -> hint block on the wire, hidden in UI reply
  `@web @git @docs` -> 3 hints on the wire | `@src/App.tsx.` -> hint `'src/App.tsx.'` | `@dir with space/...` -> dir hint only
  `Inspect @Makefile` / `@aiteam @meetings @metrics @files` -> no hint block
  `hello` + `+` -> web -> draft `hello@web ` -> wire `hello@web`, no hint
  engine_workspace_files X:\ limit 400 -> 400 files / 33 ms (docs, automations, evals absent; PromptBar.tsx probe false)
  cleanup: custom provider + key + trusted repo removed; app data restored from backup (4 dirs, byte counts match)
```

**Result:** `/` menu, filtering, prompt expansion, mode commands, 8/8 workbench commands, 8 action
invocations, 35/35 navigation commands, `@` source/file autocomplete and on-the-wire hint expansion
**PASS** on `6e97451` (Windows, loopback mock). 14 defects/edge cases logged above - F1 (High):
mid-sentence `/b` + Enter executes `/bypass`; `/fork` and `/memory` do not do what their labels say;
paths with spaces, a trailing period, root no-extension files and `+` with an existing draft lose or
corrupt `@` hints; the 400-file cap drops whole directories from `@` repo files.
`scripts/e2e-smoke.mjs` Windows CLI detection fixed (`git`/`rg` now `[OK]`). Live cloud model turn
**BLOCKED** (no provider credentials on host; loopback mock only).

## Bypass default, web_fetch redirects, memory notes & command overflow (`#393`, 2026-12-29, @hsaif2208-a11y)

Base: `origin/main` `619dab1` + the one-line `run_command` overflow-retain fix in `src-tauri/src/agent_engine.rs` (see F1). Windows 11 Home 10.0.26300 x64; release exe rebuilt from that tree (`17,909,248` bytes, SHA-256 `A5F8F688CBC3221420616279EBE9F2CD5B91CE1FE55A907204A78D7177B5DE3B`), rebuilt `frontend-upgrade/dist` served on `127.0.0.1:5173`; real Tauri webview over WebView2 CDP (:9367); loopback OpenAI-compatible mock (`qa393-mock`, 127.0.0.1:48063) - no provider credentials on this host, so every model call went to the loopback mock. Engine runs used the real `engine_run_start` / `engine_run_poll` IPC; the memory auto-load was additionally checked through a normal UI composer turn. App data (`%LOCALAPPDATA%\com.oqvian.kova-agent`, `%LOCALAPPDATA%\kova-agent`, `%APPDATA%\kova-agent`, `%USERPROFILE%\.kova-agent`) was backed up and restored byte-for-byte (`restoreOK=true`); `~/.kova` did not exist before the run, was created by the memory/overflow tests, captured as evidence, and removed afterwards.

Evidence: `automations/evidence/issue393-bypass-redirects-memory-overflow.json`, screenshot `automations/evidence/issue393-memory-ui.png`.

| Area | Check | Windows | Linux | Notes |
| --- | --- | --- | --- | --- |
| Bypass default (Rust engine) | `engine_run_start` with `permission_mode` omitted: normal edit + `.env` write + command, no approval pause | **PASS** | **BLOCKED** | Snapshot `permissionMode:"bypass"`, `pendingApproval` never set; 4/4 tools ok: `write_file qa393-bypass.txt` (18 B) -> `edit_file` (replaced 1) -> `write_file .env` (34 B, `QA393_ENV_TOKEN=written-in-bypass`) -> `run_command node -e console.log('QA393-CMD-OK')` (`[exit=0]` + `QA393-CMD-OK`); files verified on disk; system prompt contained `Mode: BYPASS`. No Linux host/WSL/Docker on this box. |
| Composer default vs engine default | Web UI permission mode at launch vs `PermissionMode::default()` | **PASS (observed)** | **BLOCKED** | Composer shows `Ask` before any slash command (and sends `permissionMode` on every run); `/bypass` switches it to `Bypass`. The Rust engine defaults to `Bypass` when `permission_mode` is omitted. See F2. |
| Explicit Ask contrast | `permission_mode:"ask"` pauses until approved | **PASS** | **BLOCKED** | `write_file qa393-ask.txt` raised `pendingApproval` (`callId call_qa393_ask-write_0`, `allowAcceptEdits true`); `engine_run_approve` -> run completed, file written. |
| `web_fetch` redirects | 301 / 302 / 303 / 307 / 308 -> final public page | **PASS** | **BLOCKED** | `https://httpbin.org/redirect-to?...&status_code=N` for each code landed on `Example Domain` body (one hop per code, SSRF re-check per hop). |
| `web_fetch` redirect edges | Relative `Location`, https->http, >10 hops, `file://` target | **PASS** | **BLOCKED** | `/relative-redirect/2` followed relative hops to httpbin `/get` JSON; https->http 302 `example.com` returned body; `/redirect/12` -> `Too many redirects (HTTP 302; exceeded 10 hops).`; `httpbingo` 302 to `file:///C:/Windows/win.ini` -> `Only http:// and https:// URLs are allowed`. |
| `web_fetch` redirect to private host | Public redirector -> `http://127.0.0.1/` / `https://localhost/` | **NOT RUN** | **BLOCKED** | httpbin.org and httpbingo.org both answer **403 themselves** for loopback/private redirect targets, so no `Location` reaches the engine. Per-hop revalidation is at `agent_engine.rs:2594-2600` (`resolve_public_web_target` each hop); direct private-URL blocks were covered in `#395`. |
| `memory_note_save` | Write `~/.kova/MEMORY.md` + `USER.md`, read back, reject bad input | **PASS** | **BLOCKED** | `memory_note_read` first returned `(empty)`; saves -> `Saved 73 bytes to C:\Users\User\.kova\MEMORY.md` / `Saved 43 bytes to C:\Users\User\.kova\USER.md` (SHA-256 `30B15DCF...` / `B1699C83...`); reads returned both notes; target `bogus` -> `Invalid memory target 'bogus' (use 'memory' or 'user')`; blank content -> `Memory content cannot be empty`. |
| Memory auto-load (new engine session) | Fresh session (`sessionId:null`) includes both files | **PASS** | **BLOCKED** | New run with `toolAccess:"full"`: 9,649-char system prompt contained `# User instructions (USER.md)` and `# User instructions (MEMORY.md)` with both saved texts (blocks at offsets 8,367 / 8,441). |
| Memory auto-load (UI turn) | `/bypass` + composer turn in a new session | **PASS** | **BLOCKED** | UI turn `@web Confirm what you remember about qa393.` -> mock saw the same two `# User instructions (...)` blocks on the wire; reply rendered (`QA393-DONE-ui-memory-load`), composer idle. Screenshot `issue393-memory-ui.png`. |
| `run_command` overflow >512 KB | Full output saved to `~/.kova/tmp/tool-outputs/` and read back with `read_file` | **PASS (after fix F1)** | **BLOCKED** | 30,000-line / 1,428,878-byte stdout: tool result head+tail-capped (512 KB cap) with footer `[Full output (1428885 bytes) saved to C:\Users\User\.kova\tmp\tool-outputs\out-...-8.log - use read_file with startLine/endLine to inspect any section]`; saved file 1,428,885 B, SHA-256 `F3A18BDE...`; deep marker (stdout line 20,000) absent from the capped result, `read_file` lines 19,999-20,001 returned `[Showing lines 19999-20001 of 30001]` including `QA393-DEEP-MARKER-7f3a9c2e-DEEP`; head read lines 1-2 returned `exit=0` + `QA393-LINE-1-...`. **Before the fix (base `619dab1`):** tool result 131,112 B ending in `...[output stream capped]`, no footer, no file, `read_file` impossible - see F1. |
| Live cloud model turn | Real provider turn | **BLOCKED** | **BLOCKED** | No provider credentials on this host; all model calls went to the loopback mock. |

### Findings (`#393`)

| ID | Severity | Finding |
| --- | --- | --- |
| F1 | **High (fixed in this PR)** | `run_command` disk-backed overflow was unreachable. The `run_command` branch called `governor::run_command_captured_with_stream(..., MAX_SUBPROCESS_RETAIN_BYTES (128 KB), ...)`, so `combined` could never exceed `MAX_TOOL_OUTPUT_BYTES` (512 KB) and the `combined.len() > MAX_TOOL_OUTPUT_BYTES` branch that calls `persist_overflow_tool_output_in` never ran; a ~1.43 MB command returned a 131,112-byte result ending `...[output stream capped]`, wrote nothing to `~/.kova/tmp/tool-outputs/`, and the deep marker could not be read. The existing unit test only exercised `persist_overflow_tool_output_in` directly. **Fix:** pass `MAX_SUBPROCESS_KILL_BYTES` (256 MB) as the retain cap for `run_command` so >512 KB output reaches the existing head/tail cap + disk persist branch (returned tool output stays capped at 512 KB; the saved file holds the full output; verified by the row above). |
| F2 | Medium (docs/UX) | "Bypass default" is true for the Rust engine (`#[default] Bypass` in `PermissionMode`) but not for the web composer: `homePermissionMode` starts at `'ask'` (`main.tsx`) and every UI run sends `permissionMode`, so normal UI edits/commands still prompt until the user picks `/bypass` or cycles the permission chip. Clarify in user docs or align the UI default. |
| F3 | Low | `read_file` counts the persisted `exit=0` prefix as line 1 of the overflow log, so file line numbers are stdout line numbers + 1 (the deep marker on stdout line 20,000 is file line 20,001); the footer does not mention the prefix. |
| F4 | Info (by code inspection) | Global instruction files (`~/.kova/USER.md`, `MEMORY.md`, ...) are only injected when the tool tier is not `None` (`agent_engine.rs:9761`); greetings / short chats that select `ToolTier::None` (or greetings, which force `None`) will not see saved notes. |

### Command log (Windows, v0.9.8 dev build `619dab1` + F1 fix, 2026-12-29)

```text
$ cargo build --release --manifest-path X:\src-tauri\Cargo.toml   # 619dab1 + run_command overflow retain fix
  Finished `release` profile [optimized] | kova-agent.exe 17,909,248 B sha256 A5F8F688...5DE3B
$ powershell -File run-app-393.ps1   # backs up app data + ~/.kova; mock :48063; static dist :5173; CDP :9367
  engine_run_start(permission_mode omitted) -> permissionMode=bypass, no pendingApproval, 4/4 tools ok, .env 34 B written
  engine_run_start(permission_mode=ask)     -> pendingApproval call_qa393_ask-write_0 -> approve -> completed
  web_fetch httpbin 301/302/303/307/308     -> Example Domain body (5/5)
  web_fetch /redirect/12                    -> Too many redirects (HTTP 302; exceeded 10 hops).
  web_fetch /relative-redirect/2            -> followed to httpbin /get JSON
  web_fetch httpbingo 302 -> file://...     -> Only http:// and https:// URLs are allowed
  memory_note_save memory/user              -> Saved 73 bytes / 43 bytes; ~/.kova/MEMORY.md, USER.md
  new engine session + UI turn              -> system prompt contains # User instructions (USER.md)/(MEMORY.md)
  run_command node (30,000 lines, 1,428,878 B stdout)
    -> tool result capped 512 KB + "[Full output (1428885 bytes) saved to C:\Users\User\.kova\tmp\tool-outputs\out-...-8.log ...]"
    -> read_file 19999..20001 -> "[Showing lines 19999-20001 of 30001]" + QA393-DEEP-MARKER-7f3a9c2e-DEEP
  restore: restoreOK=true (920/53/7/7 files, no diffs; ~/.kova removed as it was absent before)
```

## v0.9.7 (Hotfix) startup, Linux AppImage static & subscription CLI path (`#394`, 2026-12-29, @hsaif2208-a11y)

Release under test: `v0.9.7` **KOVA AGENT v0.9.7 (Hotfix)**, published 2026-12-28T13:28:08Z. Tag object `456828c` peels to commit `617c150` ("feat(engine): default PermissionMode to Bypass for uninterrupted autonomous runs"). Assets downloaded with `gh release download v0.9.7`: `KOVA.AGENT_0.9.7_x64-setup.exe` 6,806,298 B SHA-256 `A533B357...` (matches release digest), `KOVA.AGENT_0.9.7_amd64.AppImage` 87,706,104 B SHA-256 `D54C6EF0...` (matches release digest). Windows 11 Home 10.0.26300 x64, non-elevated; **no Linux host/WSL/Docker** on this box.

Evidence: `automations/evidence/issue394-v097-hotfix-cli-smoke.json`, screenshots `automations/evidence/issue394-v097-launch.png` and `automations/evidence/issue394-v097-after-cli.png`.

| Area | Check | Windows | Linux `.AppImage` | Notes |
| --- | --- | --- | --- | --- |
| Release assets | Download, size, SHA-256 vs GitHub digest | **PASS** | **PASS (static)** | `.exe` 6,806,298 B sha256 `A533B357...A30D`; AppImage 87,706,104 B sha256 `D54C6EF0...4BDB` - both match the release digests. |
| Tag config | `plugins.updater` present in v0.9.7 tag | **PASS (static)** | **PASS (static)** | `v0.9.7:src-tauri/tauri.conf.json` -> version `0.9.7`, `plugins.updater` present (keys `pubkey`, `endpoints`; pubkey empty), `Cargo.toml` 0.9.7. The `v0.9.6` tag has no `plugins.updater` key - the startup-panic fix commit is in the v0.9.7 tag inputs. |
| Clean install | Silent `/S` install, files, version, registry, shortcuts | **PASS** | **BLOCKED** | Exit 0 -> `%LOCALAPPDATA%\KOVA AGENT`: `kova-agent.exe` 23,821,312 B (FileVersion/ProductVersion **0.9.7**, NotSigned, sha256 `FF34F146...`), `ox-ctx.exe` 1,291,264 B (0.9.7), `uninstall.exe` 81,020 B; uninstall entry `KOVA AGENT` DisplayVersion 0.9.7 (publisher oqvian); Desktop + Start-menu shortcuts. |
| Clean launch / no `plugins.updater` panic | Fresh app data, window, CDP page, `app_info`, stability | **PASS** | **BLOCKED** | Window `KOVA WORK` + CDP page on `http://tauri.localhost/` ready in **2.86 s**; `app_info` = `KOVA AGENT 0.9.7 / rust-tauri-v2 / windows / x86_64`; prompt bar rendered; no panic/updater text in the DOM; process alive + responding after the CLI driver; 0 matching Application error events since launch; `WM_CLOSE` exit code 0, 0 leftover `kova-agent` processes. |
| Uninstall + data restore | `/S` uninstall, cleanup, original data restored | **PASS** | **BLOCKED** | Uninstall exit 0; install dir, Desktop/Start-menu shortcuts and registry entry removed; original app data restored byte-for-byte (`restoreOK=true`; 920/53/7/7 files, 0 diffs; `~/.kova` absent before and after). |
| Linux AppImage live launch | Run the AppImage on Linux | **N/A** | **BLOCKED** | Static only: ELF64 x86-64 ET_DYN, AppImage magic `AI\x02` (type 2) at offset 8, squashfs 4.0 **zstd** superblock at offset 944632 (531 inodes, block size 131072, 86,760,880 bytes used). Not executed - no Linux host; not marked PASS. |
| Real subscription CLIs | `codex-sub` / `claude-sub` / `gemini-sub` / `opencode-sub` real turns incl. `npm install`, `curl`, asset downloads, real multi-turn context | **BLOCKED** | **BLOCKED** | None of `claude`, `codex`, `gemini`, `opencode` is installed on this host (Get-Command, npm globals, common install dirs checked) and no subscription logins exist. No real CLI turn or tool execution was possible; nothing is claimed as live CLI PASS. |
| CLI provider layer (stub) | Installed v0.9.7 spawns each CLI with unrestricted flags, captures session, resumes on follow-up | **FAIL** | **BLOCKED** | Instrumented stub executables (`claude.exe`/`codex.exe`/`gemini.exe`/`opencode.exe` compiled from `stub.rs`; log argv, print each CLI's stream-JSON; not a real CLI) on PATH for the installed app. All 4 providers completed both turns and KOVA parsed reply text + usage, **but** the shipped binary omitted the unrestricted flags and partial resume (see F1 and table below). |

### Subscription CLI argv observed from the installed v0.9.7 binary vs the v0.9.7 tag source

| Provider | Expected from `v0.9.7` tag `agent_exec.rs` | Observed turn 1 / turn 2 in shipped binary | Flags | Resume |
| --- | --- | --- | --- | --- |
| `claude-sub` | `-p --output-format stream-json --verbose --dangerously-skip-permissions -- <prompt>`; follow-up adds `--resume <sid>` | `-p --output-format stream-json --verbose -- <prompt>` / `-p --resume stub-claude-sess-1 --output-format stream-json --verbose -- <prompt>` | **FAIL** (no `--dangerously-skip-permissions`) | PASS |
| `codex-sub` | `exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -- <prompt>`; follow-up `exec resume --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -- <sid> <prompt>` | `exec --json --sandbox workspace-write --skip-git-repo-check -- <prompt>` / same `exec --json --sandbox workspace-write ...` with follow-up prompt (no resume) | **FAIL** (still sandboxed `workspace-write`) | **FAIL** (no `exec resume`) |
| `gemini-sub` | `--output-format stream-json --yolo -p=<prompt>`; follow-up adds `--resume <sid>` | `--output-format stream-json -p=<prompt>` / `--resume stub-gemini-sess-1 --output-format stream-json -p=<prompt>` | **FAIL** (no `--yolo`) | PASS |
| `opencode-sub` | `run --auto -- <prompt>`; follow-up `run --session <sid> --auto -- <prompt>` | `run -- <prompt>` / `run -- <prompt>` (no session captured, no `--session`) | **FAIL** (no `--auto`) | **FAIL** |

### Findings (`#394`)

| ID | Severity | Finding |
| --- | --- | --- |
| F1 | **High** | **The shipped v0.9.7 Windows binary does not match the v0.9.7 tag source.** Commits `09e1774` (codex network access + multi-turn `exec resume`), `771bd1c` (remove codex sandbox via `--dangerously-bypass-approvals-and-sandbox`) and `ac04e73` (auto-approve non-interactive claude/gemini/opencode runs + opencode session resume) are ancestors of the tag commit `617c150`, and `git show v0.9.7:src-tauri/src/agent_exec.rs` contains `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox --skip-git-repo-check` (codex resume), `--yolo`, `run --auto` and session resume. The installed v0.9.7 `kova-agent.exe` (sha256 `FF34F146...`, FileVersion 0.9.7) instead spawned the pre-fix argument set above (`--sandbox workspace-write`, no `--dangerously-skip-permissions`, no `--yolo`, plain `run`), so users on the v0.9.7 release still hit permission/sandbox stalls in `claude`/`codex`/`gemini`/`opencode` and lose context on codex/opencode follow-ups. Rebuild the release from tag `617c150` (or move the tag to the commit actually built) and re-run this smoke with the real CLIs installed/authenticated. `origin/main` `619dab1` contains the unrestricted flags + codex/opencode resume, but the v0.9.8 *release binary* was not re-verified here. |
| F2 | Info | Version labels: `Cargo.toml` / `tauri.conf.json` 0.9.7, root `package.json` still 0.9.6, `frontend-upgrade/package.json` 0.1.0 (same as v0.9.6 smoke). |
| F3 | Info | `plugins.updater.pubkey` is empty in v0.9.7. The plugin loads without the startup panic, but signed update verification cannot succeed until a real pubkey is configured (out of scope here). |
| F4 | Info | `npm.ps1` is blocked by the host PowerShell ExecutionPolicy (`npm.cmd` works); not a KOVA defect. Real `npm install` / `curl` / asset-download tool calls inside the CLIs remain unverified because the CLIs are not installed/authenticated. |

### Command log (Windows, v0.9.7 release, 2026-12-29)

```text
$ gh release download v0.9.7 --pattern "KOVA.AGENT_0.9.7_x64-setup.exe" --pattern "KOVA.AGENT_0.9.7_amd64.AppImage"
KOVA.AGENT_0.9.7_x64-setup.exe    6806298 B  sha256 a533b357...a30d  (matches release digest)
KOVA.AGENT_0.9.7_amd64.AppImage  87706104 B  sha256 d54c6ef0...4bdb  (matches release digest)
tag v0.9.7 -> commit 617c150 | tauri.conf version 0.9.7, plugins.updater present (pubkey "", endpoints set)
AppImage (static only): ELF64 x86-64 ET_DYN | AI\x02 at offset 8 | squashfs 4.0 zstd @944632, 531 inodes, 131072 block size

$ KOVA.AGENT_0.9.7_x64-setup.exe /S -> exit 0
  %LOCALAPPDATA%\KOVA AGENT: kova-agent.exe 23821312 B (0.9.7, NotSigned, sha256 FF34F146...), ox-ctx.exe 1291264 B, uninstall.exe 81020 B
  registry: KOVA AGENT DisplayVersion 0.9.7 | Desktop + Start-menu shortcuts created

$ kova-agent.exe (fresh app data; CDP :9368; stub claude/codex/gemini/opencode.exe first on PATH)
  window "KOVA WORK" + http://tauri.localhost/ CDP ready in 2.86 s | app_info = KOVA AGENT 0.9.7 / rust-tauri-v2 / windows / x86_64
  DOM panic/updater text: none | alive + responding after driver | Application error events: 0
  agent_run_start(providerId, prompt, cliSession) x 2 turns each:
    claude-sub   t1 argv: -p --output-format stream-json --verbose -- <prompt>                     (no --dangerously-skip-permissions)
                 t2 argv: -p --resume stub-claude-sess-1 --output-format stream-json --verbose -- <prompt>
    codex-sub    t1 argv: exec --json --sandbox workspace-write --skip-git-repo-check -- <prompt>  (no bypass flag, sandboxed)
                 t2 argv: exec --json --sandbox workspace-write --skip-git-repo-check -- <prompt>  (no exec resume)
    gemini-sub   t1 argv: --output-format stream-json -p=<prompt>                                   (no --yolo)
                 t2 argv: --resume stub-gemini-sess-1 --output-format stream-json -p=<prompt>
    opencode-sub t1 argv: run -- <prompt>                                                          (no --auto, no session captured)
                 t2 argv: run -- <prompt>                                                          (no --session)
  all 4 providers: both stub turns status completed, stub reply parsed, usage parsed (10/5, 11/6, 12/7, 13/8)
  WM_CLOSE -> exit code 0 in 0.x s | leftover kova-agent processes = 0
$ uninstall.exe /S -> exit 0; install dir/shortcuts/registry removed; original app data restored (restoreOK=true, 0 diffs)
# Linux AppImage: not executed (no Linux host) - static checks only, live launch BLOCKED
# Real claude/codex/gemini/opencode CLIs: not installed, no logins - real CLI turns BLOCKED
```

## Desktop control, headless browser & scheduled routines smoke (`#395`, 2026-12-29, @hsaif2208-a11y)

Full capabilities/requirements/caveats are recorded in [`docs/DESKTOP-CONTROL.md`](DESKTOP-CONTROL.md#issue-395-live-verification-2026-12-29-windows-11-desktop_control_status-headless-browser--scheduler). Evidence: `automations/evidence/issue395-desktop-control-smoke.json`, raw `issue395-live-{main,restart,corrupt}.json`, `issue395-fs-checks.json`, `issue395-mock-requests.json`, `issue395-site-events.jsonl`, screenshots `automations/evidence/issue395-*.png`.

Base `origin/main` `d900885` (v0.9.8) + the two backend fixes found by this smoke (`src-tauri/src/browser.rs` async `browser_embed_open`; `src-tauri/src/desktop.rs` DeskDive `next_steps` doctor fix). Windows 11 Home 10.0.26300 x64; WebView2 159.0.4402.78; real release exe over CDP (:9365); loopback OpenAI-compatible mock `qa395-mock` (no cloud credentials — every model call went to the mock); local browser fixture on 127.0.0.1:48095; real DeskDive v0.4.2. App data was backed up and restored byte-for-byte (`restoreOK=true`, 920/53/7/7 files, 0 diffs; baseline `schedules.json` SHA-256 `78D811D1…` restored). **Linux: no host/WSL/Docker → every Linux row BLOCKED.**

| Area | Check | Windows | Linux | Notes |
| --- | --- | --- | --- | --- |
| `desktop_control_status` | `id` required; unknown id rejected | **PASS** | **BLOCKED** | missing `id` → `invalid args id … missing required key id`; `bogus` → `unknown desktop control tool`. |
| `desktop_control_status` | DeskDive installed + `deskdive doctor --json` | **PASS** (after F2 fix) | **BLOCKED** | `installed:true`, `doctorStatus:"ok"`, `doctorOk:true`, `doctorIssues:[]`, `mcpDiscovered:false`, `usable:false`. Before fix: `doctorOk:false`, `doctorIssues:["deskdive run --text-only"]`, `usable:false`. |
| `desktop_control_status` | FreeFall | **PASS** (not installed path) | **BLOCKED** | `installed:false`, `usable:false`, install hint present. FreeFall not installed on this host. |
| MCP registration + discovery | `mcp_server_add` → status → remove | **PASS** (after F2 fix) | **BLOCKED** | stdio `command:"deskdive"`, `args:["mcp"]` ok (7 ms); full-path commands rejected. With MCP: `mcpDiscovered:true`, `doctorOk:true`, `usable:true` (786 ms, 6 tools); after remove: `mcpDiscovered:false`, `usable:false`. |
| Computer tab UI | `/computer` driver cards | **PASS** (after F2 fix) | **BLOCKED** | "Desktop control drivers": DeskDive **Discovered**, Freefall **Not installed** + hint; screenshot `issue395-computer-tab.png`. Before fix DeskDive showed **Issues**. |
| DeskDive live actions | `desktop_observe`/`desktop_act`/`session_*` | **PASS** (Issue #490 re-run, 2026-01-02) | **BLOCKED** (no Linux/macOS host) | Controlled fixture recipe: observe + Ctrl+A/text injection executed (marker in fixture state file), newline text fail-closed, overlay annotate, stop→terminated. Through the real KOVA app MCP store: 6 mounted tools, `desktop_control_status` mcpDiscovered/usable=true, engine turn `mcp__deskdive__desktop_observe` ok against the focused fixture window. Synthetic-input takeover probe did not trip the pause gate (injected events); real-operator takeover recorded in #67; stop re-verified. Evidence `issue490-desktop-verification.json`, `automations/desktop/evidence/issue490-*.json`. |
| Headless `web_fetch` (curl) | Non-JS fetch | **PASS** | **BLOCKED** | example.com → `Example Domain` (318 ms); `quotes.toscrape.com/js/` → shell only, no quotes (1117 ms). |
| Headless `web_fetch` (`renderJs:true`) | Edge headless DOM render | **PASS** | **BLOCKED** | quotes page → Einstein/Rowling quotes (3.9 s); example.com (2.3 s); missing page → `Page not found at that URL (HTTP 404).` (2.3 s). Needs Chrome/Edge/Chromium + curl on PATH; 60 s timeout, 16 MB cap; DNS pinned per request. |
| `web_fetch` edges / SSRF | 13 probes | **PASS** | **BLOCKED** | 13/13: non-80/443 ports, `file://`, loopback, `localhost`, `[::1]`, link-local metadata IP, embedded creds, whitespace URL, DNS failure, 404 — all blocked/failed closed with actionable errors. |
| Built-in browser: invalid schemes | `browser_embed_open` | **PASS** | **BLOCKED** | `file://` and `javascript:` → `Only http:// and https:// URLs are allowed`. |
| Built-in browser: agent tools empty state | tabs/snapshot/open_tab/click/hover | **PASS** | **BLOCKED** | empty-state notes; `open_tab` localhost/non-80-443 blocked; empty click selector error; `hover` unsupported. |
| Built-in browser: public page tools | open_tab → tabs → snapshot → fill | **PASS** | **BLOCKED** | selenium web-form opens in native child WebView2 target `Web form`; `kova-browser` listed; snapshot text + fill ok. |
| Built-in browser: pane toolbar | open local fixture via UI | **PASS** | **BLOCKED** | `/browser` toolbar → `http://127.0.0.1:48095/test.html` loads in child webview (`QA395 Local Fixture`, fixture `load` event); screenshots `issue395-browser-*-desktop.png`, `-local.png`, `-local-child.png`. |
| Built-in browser: `browser_snapshot` local page | Snapshot of localhost | **PARTIAL** (F3) | **BLOCKED** | Error `Only ports 80 and 443 are allowed for web_fetch`; built-in snapshot is a curl re-fetch via `validate_public_web_url` (static text, no live DOM/input state), not a DOM snapshot. |
| Built-in browser: DOM actions | scroll / fill / password fill / click | **PASS** (F4) | **BLOCKED** | all returned `ok:true`; fixture events `input`/`change` → `click` with `out:"Hello, qa395 typed via agent!"`; **no** `secret-input`/`secret-change` — password fill skipped by script but still `ok:true` (F4). |
| Built-in browser: Browser pane deadlock | `browser_embed_open` from webview | **PASS** (after F1 fix) | **BLOCKED** | Before: opening Browser pane froze all IPC (`browser_embed_open` timed out 10 s; later `app_info`/`scheduler_parse` timed out 3 s; DOM alive; child never loaded). After: open 170 ms, `app_info` 6–16 ms, `scheduler_parse` 2–9 ms while child open. |
| Scheduler: parser | Valid / invalid expressions | **PASS** | **BLOCKED** | 12 valid (`every 1m`→60 s floor, `every 15m`, `every 2h`, `every 1d`, `every 365d`, daily/weekdays/weekly, case-insensitive, whitespace, `daily at 9:00`); 10 rejected (`every 0m/366m/400m`, `daily at 25:00`, `weekdays at 08:60`, `weekly on funday`, `*/5 * * * *`, `0 9 * * 1-5`, `whenever`, `""`). Natural language only; UTC. |
| Scheduler: upsert validation | Bad inputs | **PASS** | **BLOCKED** | bad id, blank name/prompt, bad expr, toggle/delete unknown, delete bad/empty id — all rejected with messages. |
| Scheduler: UTC math | daily / weekdays / weekly | **PASS** | **BLOCKED** | `2026-12-29T09:00Z`, `2026-12-29T08:30Z` (Tue), `2027-01-04T10:00Z` (Mon). |
| Scheduler: due / advance / overdue | `scheduler_due_missions` | **PASS** | **BLOCKED** | not due at nextRun−1, due at nextRun; read-only leaves nextRun; `advance:true` +3600 s; not due again at same now; overdue fires once and jumps to now+interval; daily overdue → next 09:00 UTC. |
| Scheduler: pause / resume / truncation / re-upsert | state transitions | **PASS** (F8) | **BLOCKED** | paused excluded + nextRun preserved; resume recomputes now+interval; name 80 / prompt 2000 / target 64 truncation; default target `notification`; re-upsert resets `paused:false` (F8). |
| Scheduler: 64 cap | Cap + update at cap | **PASS** | **BLOCKED** | 57 created → 64; 65th → `schedule limit (64) reached`; update at cap ok; deleted 57 → 7. |
| Scheduler: unknown target | Backend vs Governor parser | **PASS** (F7) | **BLOCKED** | backend accepted `shell:rm`; Governor showed `Error: Malformed scheduled mission list.` and hid all routines until the entry was deleted + refreshed. |
| Scheduler: Governor UI | preview / save / pause / resume / delete | **PASS** | **BLOCKED** | preview `Parsed: Weekdays at 08:30 UTC`; invalid cron inline alert; Save → `Saved routine 'qa395-ui-routine'.`; Pause/Resume toggle card; Delete → `Deleted routine 'qa395-ui-routine'.`; screenshots `issue395-governor-*.png`. |
| Scheduler: restart persistence | relaunch → list/UI/due → delete | **PASS** | **BLOCKED** | `qa395-persist` identical after restart; listed in Governor with no alert; returned by due at `nextRunMs`; delete returns 7 baseline ids. |
| Scheduler: corrupt `schedules.json` | Refuse to overwrite | **PASS** | **BLOCKED** | list/due/upsert/delete → `Invalid JSON in …\schedules.json: EOF …; refusing to reset or overwrite it …`; file SHA unchanged; `scheduler_parse` still works. |
| Scheduler: mission execution | Does a due mission run? | **NOT IMPLEMENTED** (F6) | **BLOCKED** | No runner; only `Governor.tsx` calls `scheduler_due_missions` with `advance:false`; nothing calls `advance:true` or runs mission prompts. |
| Linux | All rows above | **N/A** | **BLOCKED** | No Linux host/WSL/Docker on this QA box. |

### Findings (`#395`)

| ID | Severity | Finding |
| --- | --- | --- |
| F1 | **High (fixed in this PR)** | Opening the Browser pane froze the whole Windows app: synchronous `browser_embed_open` called `Window::add_child`, which Tauri documents deadlocks on Windows from sync commands/event handlers (`tauri-2.13.1/src/window/mod.rs:1192-1195`, wry#583). Fixed by making `browser_embed_open` an `async` command with `OPEN_LOCK` + sync `embed_open_sync` helper. |
| F2 | **High (fixed in this PR)** | Healthy DeskDive v0.4.2 reported `doctorOk:false` / `usable:false` and Computer tab **Issues** because `parse_deskdive_doctor` appended `next_steps:["deskdive run --text-only"]` to `issues` for a `status:"ok"` payload. Fixed in `src-tauri/src/desktop.rs` (`next_steps` only surfaced when status is not healthy) + regression test. |
| F3 | Medium | Built-in `browser_snapshot` re-fetches via curl/`run_web_fetch` with `validate_public_web_url` instead of reading the live DOM: static text only, and fails with `Only ports 80 and 443 are allowed for web_fetch` on localhost/non-80/443 pages the toolbar can open. |
| F4 | Low | Built-in `browser_action fill` skips `type=password` inputs (no `secret-input`/`secret-change` events observed) yet returns `{"ok":true}` with no indication it was skipped. |
| F5 | Low | Agent `browser_action open_tab` blocks loopback/private hosts and non-80/443 ports, while the Browser pane toolbar can open `http://127.0.0.1:<port>/` directly. |
| F6 | Medium | Scheduler is storage + next-run math + UI only — there is no execution runner; no production caller of `scheduler_due_missions` uses `advance:true`. |
| F7 | Medium | `scheduler_upsert` accepts any target string (`shell:rm`); Governor's strict mission parser then rejects the whole list (`Malformed scheduled mission list.`) and hides every routine. |
| F8 | Low | Re-upserting an existing routine resets `paused` to `false` (re-enables a paused routine). |
| F9 | Info | Parser is natural-language only (cron rejected); `every 1m` floors at 60 s; quantity 1..=365; all times UTC, no timezone setting. |

**Result:** Windows `#395` smoke **PASS** after the two fixes — `desktop_control_status` validation + real DeskDive MCP discovery (6 tools) + Computer tab; headless `web_fetch` curl vs `renderJs:true` (JS quotes, example.com, 404) and 13/13 SSRF/scheme/port edges; built-in browser pane/tools with fixture-confirmed fill/click/scroll and password-fill skip; scheduler parser matrix, UTC math, due/advance/overdue, pause/resume, 64 cap, Governor UI, restart persistence and corrupt-file refusal. **Linux BLOCKED** (no host). **DeskDive live actions NOT RUN** here (covered by #67). **Cloud model turn BLOCKED** (loopback mock only).

## v0.10.0 release verification — signed auto-updater, Exa `web_search`, MCP auto-discovery & compaction (`#431`, 2026-12-31, @hsaif2208-a11y)

Full matrix, command log and findings: [`docs/QA-V0.10.0-VERIFICATION.md`](QA-V0.10.0-VERIFICATION.md). Consolidated evidence: `automations/evidence/issue431-v0100-verification.json` (37/37 checks PASS) + raw `issue431-*` artifacts in `automations/evidence/` (including `issue431-updater-after-restart.png`).

Release under test: **v0.10.0** assets from GitHub release `v0.10.0` (`KOVA.AGENT_0.10.0_amd64.AppImage`, `KOVA.AGENT_0.10.0_x64-setup.exe`, `.sig`, `latest.json`). Latest at test time: **v0.10.2** — the installed v0.10.0 exe was updated live to v0.10.2 through the real `/releases/latest/download/latest.json`; the feature checks ran on the installed v0.10.2 exe. Windows 11 Home 10.0.26300 x64; WebView2 CDP; loopback mock model `qa431-mock` for model turns; real Exa MCP network call for `web_search`. Real app-data dirs backed up and restored byte-for-byte (`restoreOK=true`, 0 diffs for both live runs); installed app left at v0.10.2 with the same `kova-agent.exe` sha256 as before the test. **Linux: no host/WSL/Docker → live AppImage/updater rows BLOCKED; AppImage verified statically only.**

| Area | Check | Windows | Linux | Notes |
| --- | --- | --- | --- | --- |
| v0.10.0 artifacts | Size + SHA-256 vs GitHub digest (5 files) | **PASS** | **PASS (static)** | AppImage 87,996,920 B `b7e6c38e…`; setup.exe 7,068,895 B `d9ead76d…`; both `.sig` 444 B; `latest.json` 1,347 B — all match the GitHub API digests. |
| `latest.json` | Structure + signature parity | **PASS** | **PASS (static)** | `version 0.10.0`; `linux-x86_64` + `windows-x86_64`; both `signature` values equal the `.sig` files; URLs point at the v0.10.0 assets. |
| Minisign | Verify both artifacts with embedded updater pubkey | **PASS** | **PASS (static)** | Key id `F2142F441B2474FA` (from tag `v0.10.0` `tauri.conf.json`, identical to current `main`); `minisign-verify 0.3.2` ok for AppImage + setup.exe; tampered exe rejected. v0.10.2 `latest.json` signature verifies against the 10,516,039 B v0.10.2 setup.exe (`641a4363…`). |
| AppImage live smoke | Launch / self-update | **N/A** | **BLOCKED** | No Linux host. Static: ELF64, AppImage magic `AI\x02` (type 2), squashfs at offset 194183. |
| Windows installer | `KOVA.AGENT_0.10.0_x64-setup.exe /S` install | **PASS** | — | exit 0; `%LOCALAPPDATA%\KOVA AGENT\kova-agent.exe` FileVersion 0.10.0 (24,853,504 B); registry `DisplayVersion 0.10.0`. |
| Update check | Installed 0.10.0 → GitHub latest | **PASS** | **BLOCKED** | `app_check_update` → `{configured:true, updateAvailable:true, currentVersion:"0.10.0", latestVersion:"0.10.2", notes:"KOVA AGENT v0.10.2"}`; Settings → Updates panel + banner show **Update available: v0.10.2** + **Install & restart**. |
| `updater:progress` | Live download progress | **PASS** | **BLOCKED** | Clicking **Install & restart** streamed 629 events, last `{downloaded: 10,516,039, total: 10,516,039}`; UI button `Installing…` 1…100%. |
| `app.restart()` | Live Install & restart | **PASS** | **BLOCKED** | Process closed 23.1 s after click; new CDP target 38.1 s after click; `app_info` 0.10.2; `app_check_update` `{updateAvailable:false, currentVersion:"0.10.2"}`; panel "You're up to date v0.10.2 is the latest available version."; installed exe 0.10.2 sha256 `ECC594BC…` = pre-test 0.10.2 install. |
| `web_search` | Zero-key Exa MCP | **PASS** | **BLOCKED** | No search keys configured; `web_search` `{query:"Kubernetes official documentation", limit:3}` → `ok:true`, `(source: Exa)`, live Kubernetes docs title/URL/highlights (zero-key MCP text shape), untrusted-wrapped and returned to the model. |
| `.mcp.json` | Repo-local discovery + execution | **PASS** | **BLOCKED** | Trusted scratch repo `.mcp.json` → `mcpServers.qa431` (node stdio echo server); 43 tools offered incl. `mcp__qa431__echo`; call `{text:"hello-mcp-431"}` → `QA431-MCP-ECHO: hello-mcp-431`. |
| `start_preview` → `bg_stop` | Serve, probe, stop | **PASS** | **BLOCKED** | `start_preview {path:"site", port:4317}` → `id=preview-4317`; GET → **200** `qa431 preview ok`; `bg_stop {id:"preview-4317"}` → `Stopped preview server preview-4317`; GET → **ECONNREFUSED**. |
| `session_search` | Find earlier session excerpt | **PASS** | **BLOCKED** | Codeword session `esess-1798659946717-7` found from a new session; hits include its `run_completed`/`assistant_message` excerpts. |
| `create_skill` | Write `~/.kova/skills/<slug>/SKILL.md` | **PASS** | **BLOCKED** | `Created skill 'qa431-echo-skill' at C:\Users\User\.kova\skills\qa431-echo-skill\SKILL.md (active immediately with zero restart)`; file verified on disk (restored afterwards). |
| `/compact <focus>` | Focus summary + event | **PASS** | **BLOCKED** | `engine_session_compact` (UI args: `focus`) → `compacted:true`, `summarizedEvents:6`, summary starts `## Focus\ndeployment checklist rollback canary`; `session_compacted` event appended (totalEvents 16→17). |
| 85% auto-compaction | Threshold trigger + control | **PASS** | **BLOCKED** | Default `autoCompactThresholdPct: 85`; mock turn 1 `prompt_tokens=115000 + 200` → 115,200 ≥ 108,800 (85% × 128k) → `session_compacted` event (seq 6, `summarizedEvents:2`) before turn 2, run completed in 2 turns. Control at 50,100 tokens: no `session_compacted` event. |
| Data safety | Backup/restore + install state | **PASS** | — | Updater run: 937/78/7/7/2 files restored, 0 diffs; features run: 937/78/7/7/2 files restored, 0 diffs; no leftover processes; installed app ends at v0.10.2 (same exe sha256). |

**Findings (`#431`)**

| ID | Severity | Finding |
| --- | --- | --- |
| F1 | Info | No Linux host → AppImage/AppImage-update rows BLOCKED (static checks pass). Run live on a Linux host/CI. |
| F2 | Low | Settings → Updates only auto-checks on first visibility; if opened before the check resolves it briefly shows "Not checked yet … Current version Unknown" until **Check for updates** is clicked. |
| F3 | Info | Update checks always hit `releases/latest/download/latest.json`: an installed v0.10.0 is offered v0.10.2 (the v0.10.0 `latest.json` asset is still correct — statically verified). |
| F4 | Info | `/compact <focus>` + 85% auto-compaction verified at engine IPC + SQLite `agent_events` level (not by typing in the composer); cloud model turns not run (loopback mock only). |

**Result:** Windows `#431` verification **PASS** — v0.10.0 artifacts/digests/signatures verified offline; live installer + signed in-app updater v0.10.0 → v0.10.2 with progress events and `app.restart()`; zero-key Exa `web_search`, `.mcp.json` discovery/execution, `start_preview`→`bg_stop`, `session_search`, `create_skill`, `/compact <focus>` and 85% auto-compaction all verified on the installed v0.10.2 build. **Linux live rows BLOCKED** (no host). **Cloud model turn BLOCKED** (loopback mock only).

## v0.10.5 Architecture & Offline Replay Verification (#508 / #509)

Host: Linux x86_64 (local verification run, 2027-01-03). Evidence: `automations/evidence/issue508-replay-eval.json`.

| Area | Check | Linux | Windows | Notes |
| --- | --- | --- | --- | --- |
| Offline replay schema | `python3 evals/run_replay_eval.py self-check` | **PASS** | **BLOCKED** | 4/4 golden recordings validated against required schema. |
| Offline replay suite | `python3 evals/run_replay_eval.py --kova-bin src-tauri/target/debug/kova` | **PASS** | **BLOCKED** | 4/4 PASS (`taint-escalation`, `compaction-budget`, `tampered-chain`, `clean-readonly-plan`). |
| Rust Clippy gate | `cargo clippy --all-targets --no-deps -- -D warnings` | **PASS** | **BLOCKED** | 0 warnings after extracting `compaction.rs` and `web_tools.rs`. |
| Release links | `npm run check:links` | **PASS** | — | Consistent at `v0.10.4`. |
| Architecture modules | `event_bus`, `tool_registry`, `exec_backend`, `replay`, hybrid memory, ACP cancel/steer, daemon SSE | **PASS** | **BLOCKED** | Covered by Rust unit/integration tests and CI. |
