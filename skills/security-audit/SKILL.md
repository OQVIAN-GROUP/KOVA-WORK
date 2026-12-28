---
name: security-audit
description: Focused security review for secrets handling, path traversal, loopback bindings, CSP/CORS, workspace isolation, and dependency hygiene in KOVA AGENT. Use before merging security-sensitive changes or releases.
---

# Security Audit

Targeted audit checklist for KOVA AGENT's desktop, Rust engine, and relay surfaces.

## Checklist

### 1. Secrets & credential display

- No API keys, tokens, passwords, or `.env` values committed to git or written to plaintext logs.
- Vault/keychain entries stay write-only and use `0600` permissions on disk.
- UI-boundary scrubbing (`scrub_snapshot_for_ui`) redacts raw token values before displaying chat or diff output.

### 2. File & path safety

- File tools reject path traversal (`..`), absolute escape paths, and symlink escapes when scoped to a repo.
- Destructive git operations require explicit user intent or `Bypass` mode.

### 3. Network & origin boundaries

- Local servers (relay, webhook, SSE) bind to loopback by default.
- Webhook auth fails closed and validates `Host` headers against DNS rebinding.
- CSP / CORS rules do not use wildcard `*` origins for privileged endpoints.

### 4. Workspace isolation & output

- Relay rooms, messages, sessions, and memory queries are scoped by `workspace_id`.
- Untrusted external tool data (web fetch, MCP responses) is wrapped in `<untrusted_external_data>`.
- Run `automations/secret-leak-sweep.sh` when auditing before a release.
