# KOVA Work for VS Code

Thin zero-dependency VS Code extension connected to KOVA's `kova acp` stdio JSON-RPC server. It adds a native **KOVA Work** chat sidebar with streaming replies, tool status, diff previews, approval buttons, and cancel/steer controls.

## Prerequisites

Install the `kova` CLI and make sure it is on your `PATH` (or set `kova.binaryPath`):

```sh
curl -fsSL https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.sh | sh
```

The extension launches `kova acp` over stdio and negotiates a session with `initialize` + `session/new`.

## Features

- **Chat panel** (`KOVA Work` activity-bar view): streamed `session/update` `agent_message_chunk` replies in a Webview.
- **Tool activity**: live `tool_call_update` cards (`in_progress` / `completed` / `failed`).
- **Diff preview**: file-change diffs emitted by ACP tool calls render inline and open in a side-by-side preview panel (`KOVA: Preview Last Diff`).
- **Approval buttons**: `permission_request` cards offer **Allow once**, **Allow edits**, and **Deny**, sent through `session/approve`.
- **Cancel / steer**: cancel the active turn via `session/cancel` or inject mid-turn guidance via `session/steer`.
- **Keyboard shortcuts**: `Ctrl/Cmd+Enter` sends; `Esc` cancels a running turn; `/new` starts a fresh session.

## Commands

- **KOVA: Open Chat Panel** (`kova.openChat`)
- **KOVA: New ACP Session** (`kova.newSession`)
- **KOVA: Cancel Run** (`kova.cancelRun`)
- **KOVA: Steer Run** (`kova.steerRun`)
- **KOVA: Preview Last Diff** (`kova.previewDiff`)
- Legacy one-shot commands: `kova.runTask`, `kova.askActiveFile`, `kova.reviewSelection`, `kova.doctor`

## Configuration

- `kova.binaryPath` (default: `"kova"`)
- `kova.acpArgs` (default: `["acp"]`)
- `kova.provider` (default: `"openai-api"`)
- `kova.model` (default: `""`)
- `kova.permissionMode` (default: `"plan"`; `bypass` is never allowed over ACP)
- `kova.effort` (default: `"auto"`)

## Tests

```bash
cd extensions/vscode && node --test test/*.test.mjs
node --check extensions/vscode/extension.js
```

For Zed, Neovim, and JetBrains, point them directly at `kova acp` (see [docs/EDITOR-INTEGRATION.md](../../docs/EDITOR-INTEGRATION.md)).
