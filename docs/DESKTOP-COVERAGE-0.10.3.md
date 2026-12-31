# KOVA WORK desktop coverage for v0.10.3

This review compares the supplied eight-layer architecture map with the desktop navigation, Tauri command registry, and React callers. It distinguishes user-facing workflows from internal services. A command appearing in source alone does not prove that an account, local tool or remote service works on a user's machine.

| Layer | Existing surfaces | Changes and boundaries |
| --- | --- | --- |
| 1 · Entry points | Chat, tool output and diffs, context meter, session export, workspace switcher, settings | Keep CLI, ACP, browser and editor companions and GitHub Action as independent clients. Preserve the local AI Team profiles and dropdowns. |
| 2 · Desktop runtime | Terminal, browser, settings updates and diagnostics | Use existing native services. Packaging, window lifecycle and update signature verification stay in the runtime. |
| 3 · Agent harness | Model router, permissions, hooks, memory, checkpoint list, session search, code search and worktrees | Add project configuration summaries and language queries to Context explorer. Add persona discovery and recent learning changes to Harness tools. Add a repository overview with Git, model and sandbox information to Repository tools. Connect live compaction and turn checkpoint restoration. |
| 4 · Authentication and audit | Secret vault, audit log, provider setup | Add OpenRouter and GitHub device sign-in in Model router. GitHub requests profile access only. Keep the secret in the vault and match OpenRouter's provider key. |
| 5 · Operations | Live dashboard, job queue, schedules, webhooks, local servers | Show workspace background subagents and cancellation. Show scheduled job provenance and retry details. Add 30-day prompt-cache statistics in Report. The native worker follows app startup and shutdown. |
| 6 · Collaboration | Workspaces, People, Meetings, relay, SMTP | Add gateway configuration and write-only token setup in Email & desktop. Receiving real events still requires platform configuration. |
| 7 · Distribution and evaluations | Updates, diagnostics, Evals, Extensions | Keep installers, package signing, external benchmark runners and publishing in their existing build and CLI workflows. |
| 8 · Hosted services | The map describes a future hosted service | No hosted subscription, billing, cloud execution, marketplace or sync backend is provisioned by this local update. |

## Design and performance plan

1. Reuse settings rows, action buttons, status notices and operations panels. Load details in their existing screens. Keep project configuration values and credentials out of the summary.
2. Request repository inspection, language queries, learning history and personas on demand. Scope background job updates to the active workspace, pause on hidden documents and back off after errors. Keep blocking GitHub and language server requests off the UI thread.
3. Preserve keyboard access, visible errors and explicit confirmation for file restoration. Require a trusted repository, an exact turn checkpoint and no active engine runs. Git checkout can overwrite and stage tracked files. Later files may remain. It does not rewind chat history.
4. Validate desktop builds with type checking, frontend and Rust tests, and local launch verification. Separately test live sign-ins, configured gateways and language servers on a consenting account and repository. Compare idle CPU, peak memory, scrolling and interaction latency on low-, mid- and high-end hardware before claiming performance targets.

## Remaining product decisions

- AI Team profiles currently save preferences. Live task assignment needs a defined mapping from a saved agent to a runtime session, explicit permission inheritance, cancellation and status recovery.
- For the optional hosted layer, establish tenant isolation, identity, retention, metering and deployment ownership before adding account controls. Follow with isolated remote execution and opt-in sync with conflict handling.
- Keep internal event writers, breaker accounting, gateway webhook ingestion and automatic command expansion in their existing backend paths.
