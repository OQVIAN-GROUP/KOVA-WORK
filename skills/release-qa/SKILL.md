---
name: release-qa
description: Run an end-to-end release QA checklist for KOVA AGENT covering Linux AppImage, Windows setup.exe, startup smoke, updater config, CLI/engine parity, and checksum verification. Use before publishing or signing off a release.
---

# Release QA Checklist

Evidence-first verification for shipping a KOVA AGENT desktop release (`vX.Y.Z`).

## Workflow

### 1. Build & static checks

- Run `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.
- Run `cargo test --manifest-path src-tauri/Cargo.toml --lib`.
- Run `npm --prefix frontend-upgrade test && npm --prefix frontend-upgrade run build`.
- Run `node scripts/e2e-smoke.mjs` and confirm installed CLIs / local endpoints are reported cleanly.

### 2. Updater & version integrity

- Confirm version matches across `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and release tag.
- Verify `plugins.updater` is configured in `src-tauri/tauri.conf.json` so startup never panics.
- Confirm release assets exist and are non-empty:
  - `KOVA.AGENT_<version>_amd64.AppImage`
  - `KOVA.AGENT_<version>_x64-setup.exe`

### 3. Runtime smoke checks

- App launches cleanly with zero panic or blank screen.
- Default permission mode is `Bypass`, context gauge updates live, and `/compact` displays a summary card and resets the meter.
- CLI providers (`claude-sub`, `codex-sub`, `gemini-sub`, `opencode-sub`) execute and resume sessions cleanly.
- Token/secret values never appear unredacted in the chat UI or file diffs.

### 4. Sign-off report

- Record exact commit SHA, OS/architecture tested, artifact sizes, test pass counts, and any known follow-up issues.
