# Kernel-level Command Sandboxing (`#439`)

`run_command` can wrap child processes in an OS-level sandbox so a confined command cannot write outside its allowed roots (and optionally cannot use the network). Sandboxing is **optional**: it is controlled by the persisted intent policy (`governor_policy_set` → `<hive>/intent_policy.json`) or the `KOVA_SANDBOX` / `KOVA_SANDBOX_MODE` environment overrides. Existing command-string / path checks stay in place as the first line of defence.

Implementation: `src-tauri/src/governor.rs` (`SandboxMode`, `resolve_sandbox_mode`, `choose_sandbox_backend`, `plan_sandbox_command`, `wrap_command_in_sandbox_mode`, Landlock backend) + `run_command` wiring in `src-tauri/src/agent_engine.rs`.

## Modes

| `sandboxMode` | Filesystem writes | Network |
| --- | --- | --- |
| `read-only` | only `/tmp` and `/dev/null`; the workspace is read-only | allowed unless `allowNetwork:false` |
| `workspace-write` (default) | workspace cwd, `/tmp`, `/dev/null`; everything else read-only | allowed unless `allowNetwork:false` |
| `danger-full-access` | no OS sandbox (no wrapping) | unrestricted |

- `sandboxEnabled` stays the master switch for the persisted policy: `false` → effective mode `danger-full-access` (backward compatible with older configs).
- Policy JSON gains `"sandboxMode": "read-only" | "workspace-write" | "danger-full-access"` (default `workspace-write`); old policy files without the field behave exactly as before (`sandboxEnabled:true` → `workspace-write`).
- Environment overrides: `KOVA_SANDBOX=1|true|yes|on` forces the policy's configured mode (or `workspace-write` when the policy is disabled); `KOVA_SANDBOX=0|false|no|off` disables; `KOVA_SANDBOX_MODE=<mode>` wins over everything when it parses. Invalid values are ignored.
- `allowNetwork:false` is honoured by every backend that can enforce it; if the only available backend cannot restrict networking (Landlock ABI < 4 with `bwrap` missing) the sandbox falls back with a diagnostic instead of pretending to enforce it.

## Backends

| Platform | Detection order | Wrapping |
| --- | --- | --- |
| Linux | `bwrap` on PATH → in-process **Landlock** (`landlock_create_ruleset` ABI probe; needs kernel ≥ 5.13, network restriction needs ABI ≥ 4 / kernel ≥ 6.7) → none | `bwrap --unshare-pid [--unshare-net] --die-with-parent --new-session --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp [--bind cwd cwd] --chdir cwd -- <bin> <args…>`; Landlock installs a ruleset in the forked child (`pre_exec`) allowing write access only on the allowed roots (`workspace-write`: cwd + `/tmp` + `/dev/null`; `read-only`: `/tmp` + `/dev/null`) and, on ABI ≥ 4 with `allowNetwork:false`, denying TCP bind/connect |
| macOS | `sandbox-exec` (Seatbelt) on PATH | `sandbox-exec -p '<profile>' <bin> <args…>`; profile: `(allow default) (deny file-write*)` then `(allow file-write* (subpath cwd) /tmp /private/tmp /dev/null)` for `workspace-write` (only `/tmp`, `/private/tmp`, `/dev/null` for `read-only`), plus `(deny network*)` when networking is disabled |
| Windows | none (only the existing job-object policy metadata is reported) | not wrapped — falls back gracefully with a diagnostic |
| other | none | not wrapped — falls back gracefully |

Landlock is implemented with raw syscalls (no extra crate or helper binary): `landlock_create_ruleset`, `landlock_add_rule` (`LANDLOCK_RULE_PATH_BENEATH`), `prctl(PR_SET_NO_NEW_PRIVS)`, `landlock_restrict_self`; only write-ish filesystem rights are handled, so reads/exec stay unrestricted. A failure while installing the ruleset surfaces as a spawn error (fail-closed), never as a silent unsandboxed run.

## Graceful fallback + diagnostics

When a confined mode is requested but no suitable backend is available, the command still runs **unsandboxed** and the tool output gains a trailing line:

```
[sandbox] sandbox mode 'workspace-write' requested but not enforced: Windows has no bwrap/Landlock/Seatbelt backend; only the job-object policy metadata is reported, so the command runs without kernel-level filesystem or network confinement
```

- `harness_sandbox_status` returns `backend`, `available`, `mode` (effective), `configuredMode`, `policyEnabled`, `allowNetwork`, `networkRestrictable`, `envOverride`, `landlockAbi`, `backends: { bwrap, landlockAbi, seatbelt }`, `diagnostic`, `enforced`, `fallbackReason` and (Windows) `windowsPolicy`.
- `harness_sandbox_preview({ bin, args, cwd })` returns the plan for the current policy/env mode: `backend`, `program`, `args`, `profile`, `mode`, `requested`, `enforced`, `allowNetwork`, `policyEnabled`, `fallbackReason`.

## Tests

Portable (`cargo test --lib sandbox`):

- `sandbox_mode_parse_resolve_and_policy_defaults` — mode parsing/aliases, kebab-case serde, old policy JSON defaulting to `workspace-write`, `resolve_sandbox_mode` with policy + `KOVA_SANDBOX`/`KOVA_SANDBOX_MODE` overrides.
- `plan_sandbox_command_bwrap_modes_and_network_toggle` — `workspace-write` bwrap args (`--ro-bind / /`, `--tmpfs /tmp`, `--bind cwd cwd`, `--chdir cwd -- bin args`), `--unshare-net` on/off with `allowNetwork`, `read-only` drops the writable cwd bind, `danger-full-access` is never wrapped and has no fallback.
- `plan_sandbox_command_seatbelt_profiles_by_mode` — Seatbelt profile/program/args for `workspace-write` vs `read-only`, `(deny network*)` toggle, `sandbox-exec` missing → fallback diagnostic.
- `plan_sandbox_command_landlock_backend_and_fallbacks` — bwrap preferred over Landlock; Landlock plan keeps the real binary/args; ABI 3 without network restriction OK, ABI 3 + `allowNetwork:false` → fallback naming Landlock ABI and bwrap; Linux/Windows/unknown without backend → `not enforced` diagnostic.
- `landlock_write_roots_follow_sandbox_mode` — write roots per mode.
- `append_sandbox_diagnostic_adds_only_fallback_reason` — `[sandbox]` line only when a fallback happened.

Linux-only (`#[cfg(target_os = "linux")]`, runs when the kernel exposes Landlock; otherwise returns early):

- `landlock_sandbox_restricts_writes_and_network` — real child processes: `workspace-write` allows writes in cwd and `/tmp`, denies writes outside; `read-only` denies workspace writes but allows `/tmp`; on ABI ≥ 4 + node available, a TCP connect succeeds with `allowNetwork:true` and fails with `EPERM`/`EACCES` with `allowNetwork:false`.
- Existing `bwrap_sandbox_args_isolate_root_and_bind_repo_cwd`, `bwrap_unshare_net_toggles_with_allow_network`, `bwrap_sandbox_executes_in_cwd_and_blocks_writes_outside_cwd` (skips when `bwrap` is absent), `seatbelt_profile_and_sandbox_status_work`, `sandbox_preview_command_returns_backend_and_args` remain green.
