# KOVA WORK Companion (Chromium Extension — MV3, v0.2.0)

Connects Chrome, Chromium, Brave, or Edge to your local **KOVA WORK** desktop app over authenticated loopback (`http://127.0.0.1:48129`).

## Install or reload
1. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `browser-extension/` folder (or click the reload icon on the existing card after updating).

## Features
- **Docked Chrome Side Panel (`sidepanel.html`):** chat beside any tab with streaming responses, quick chips (`Summarize`, `Extract table`, `Find issues`), `Copy tab`, and collapsible connection settings (`http://127.0.0.1:48129`, memory-only bearer token, optional repo path).
- **Live autonomous browser bridge:** when **Live control** is enabled, polls `GET /v1/extension/poll` and posts structured results to `POST /v1/extension/result` so the KOVA WORK engine can use `browser_tabs`, `browser_snapshot` (read-only), and `browser_action` (`click`, `fill`, `scroll`, `open_tab` — approval-gated in KOVA WORK).
- **Popup quick-send & context menu:** check daemon status, jump straight to the Side Panel, copy active tab text, or send selected text / full page context to KOVA WORK.

## Security model
- Talks **only** to authenticated loopback `http://127.0.0.1/*` (port `48129` by default — never sends browsing data to any third-party cloud).
- Bearer token is stored strictly in `chrome.storage.session` (memory only; never synced to browser cloud).
- Uses fixed `chrome.scripting.executeScript` helpers — zero `eval`, zero remote scripts.
- `open_tab` enforces `http`/`https` SSRF checks on the backend; interactive DOM mutations (`browser_action`) stay approval-gated.

## Verification
- Static unit tests: `node --test browser-extension/extension.test.mjs`.
- Live smoke (Issue #296): launch Edge (or Chrome for Testing / Chrome with manual **Load unpacked**) with the extension loaded, remote debugging on, and a fresh profile, then run the harness from the repo root:
  ```powershell
  msedge.exe --load-extension="$PWD\browser-extension" --remote-debugging-port=9354 --user-data-dir="$env:TEMP\kova-ext-smoke-profile"
  node automations/browser-extension-smoke.mjs
  ```
- The harness starts its own mock loopback daemon on `127.0.0.1:48199` (`MOCK_PORT` to override), connects to CDP port `9354` (`CDP_PORT` to override), prints a JSON report, and writes it to `automations/evidence/issue296-extension-smoke.json` (or the path passed as the first argument). It never launches or kills the browser.
- Branded Chrome 137+/159 ignores `--load-extension` from the CLI: use Edge, Chrome for Testing, or start Chrome with `--remote-debugging-port=9354` and load `browser-extension/` manually at `chrome://extensions` (Developer mode → **Load unpacked**).
