# Editor Integration

KOVA works directly inside your editor via either the native **Agent Client Protocol (`kova acp`)** or the lightweight **VS Code extension**.

## Install the `kova` CLI

**Linux / macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.ps1 | iex
```

## VS Code

The zero-dependency extension lives in `extensions/vscode/`. It adds a **KOVA Work** chat sidebar that speaks to `kova acp` over stdio, with streaming replies, tool status cards, diff previews, approval buttons (`session/approve`), and cancel/steer controls.

- `KOVA: Run Task`
- `KOVA: Ask About Active File`
- `KOVA: Review Selection`
- `KOVA: Run Doctor`

Configure `kova.binaryPath`, `kova.provider`, `kova.model`, and `kova.permissionMode` in VS Code Settings.

## ACP (`kova acp`) — Zed, Neovim, JetBrains

`kova acp` speaks JSON-RPC 2.0 over stdio (`initialize`, `session/new`, `session/prompt`, `session/cancel`, and `session/update` notifications).

Example Zed `settings.json` entry:

```json
{
  "agent_servers": {
    "KOVA": {
      "command": "kova",
      "args": ["acp"]
    }
  }
}
```
