# KOVA Agent for VS Code

Lightweight VS Code extension that drives the headless `kova` CLI directly from your editor with zero external npm dependencies.

## Prerequisites

Install the `kova` CLI:

```sh
curl -fsSL https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.sh | sh
```

## Commands

- **KOVA: Run Task** (`kova.runTask`)
- **KOVA: Ask About Active File** (`kova.askActiveFile`)
- **KOVA: Review Selection** (`kova.reviewSelection`)
- **KOVA: Run Doctor** (`kova.doctor`)

## Configuration

- `kova.binaryPath` (default: `"kova"`)
- `kova.provider` (default: `"openai-api"`)
- `kova.model` (default: `""`)
- `kova.permissionMode` (default: `"plan"`)

For Zed, Neovim, and JetBrains, use `kova acp` (see [docs/EDITOR-INTEGRATION.md](../../docs/EDITOR-INTEGRATION.md)).
