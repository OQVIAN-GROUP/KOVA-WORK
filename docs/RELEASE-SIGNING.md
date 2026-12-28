# Release Signing & Auto-Updater Setup

KOVA WORK's release workflow (`.github/workflows/release.yml`) is fully wired for **Tauri v2 auto-updates (#354)** and **Windows/macOS code signing (#355)**. Every signing step is **guarded**, so unsigned builds and forks continue passing cleanly until you add the secrets below.

## 1. Tauri v2 Auto-Updater (`#354`)

1. Generate a signing keypair once and back up the private key offline in your password manager:
   ```bash
   npx @tauri-apps/cli signer generate -w ~/.tauri/kova.key
   ```
2. Add to **GitHub → Settings → Secrets and variables → Actions**:
   - **Secret** `TAURI_SIGNING_PRIVATE_KEY` — contents of `~/.tauri/kova.key`
   - **Secret** `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — password (if set)
   - **Variable** `KOVA_UPDATER_PUBKEY` — contents of `~/.tauri/kova.key.pub`

Once set, tagged `v*` releases automatically produce `.sig` files and publish a signed `latest.json` via `scripts/generate-latest-json.mjs`.

## 2. Windows Authenticode Signing (`#355`)

Add these **Secrets** in GitHub Actions:
- `WINDOWS_CERT_PFX_BASE64` — base64-encoded `.pfx` code-signing certificate
- `WINDOWS_CERT_PASSWORD` — password for the `.pfx`

When present, `release.yml` signs `src-tauri/target/release/bundle/nsis/*.exe` with SHA-256 + DigiCert timestamping and always deletes the temporary `.pfx` inside `finally`.

## 3. macOS Build & Notarization (`#355`)

Set the **Variable**:
- `ENABLE_MACOS_RELEASE` = `true`

And add these **Secrets**:
- `APPLE_CERTIFICATE` (base64 `.p12`)
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY` (e.g. `Developer ID Application: ...`)
- `APPLE_ID`
- `APPLE_PASSWORD` (app-specific password)
- `APPLE_TEAM_ID`
