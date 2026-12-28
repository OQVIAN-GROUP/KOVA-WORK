#!/usr/bin/env bash
set -euo pipefail

echo "=== KOVA AGENT Release QA Smoke ==="
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm --prefix frontend-upgrade run build
node scripts/e2e-smoke.mjs
if [[ -x automations/secret-leak-sweep.sh ]]; then
  bash automations/secret-leak-sweep.sh
fi
echo "=== Release QA Smoke Passed ==="
