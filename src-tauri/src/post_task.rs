//! Opt-in post-task review and distillation (Issue #446).
//!
//! After a complex, completed, tool-using run, this module can (when the user
//! enables `postTaskDistillation`):
//! - save a reusable workflow skill under `~/.kova/skills/<slug>/SKILL.md`,
//! - append deduplicated durable facts to `~/.kova/MEMORY.md`, and
//! - append explicit user preferences to `~/.kova/USER.md`.
//!
//! Work is spawned on a detached background thread so it never blocks a run.
//! Content is treated strictly as untrusted data: no model output is executed,
//! slugs/paths are sanitized, secrets are scrubbed, writes are size-bounded and
//! atomic, and runs that touched untrusted content are skipped entirely.

use crate::extensions::looks_like_raw_secret;
use crate::util::{atomic_write_bytes, now_epoch_ms};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_LINE_CHARS: usize = 180;
const MAX_TOOL_NAME_CHARS: usize = 48;
const MAX_MEMORY_FILE_BYTES: usize = 32 * 1024;
const MAX_SKILL_BYTES: usize = 16 * 1024;
const MAX_RECENT_NOTIFICATIONS: usize = 20;
const SKILL_MANAGED_MARKER: &str = "managed_by: kova-post-task";

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static RECENT_NOTIFICATIONS: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();

/// Registers the Tauri app handle so background distillation can raise a UI
/// notification. Safe to call once during app setup.
pub fn init_app_handle(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

fn recent_slot() -> &'static Mutex<Vec<Value>> {
    RECENT_NOTIFICATIONS.get_or_init(|| Mutex::new(Vec::new()))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DistillationEntry {
    /// `skill` | `memory` | `user`
    pub kind: String,
    /// `saved` | `updated`
    pub action: String,
    pub title: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DistillationOutcome {
    pub workspace_id: String,
    pub session_id: String,
    pub entries: Vec<DistillationEntry>,
    pub skipped_reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct DistillRequest {
    pub base_dir: PathBuf,
    pub enabled: bool,
    pub completed: bool,
    pub untrusted_content_seen: bool,
    pub workspace_id: String,
    pub session_id: String,
    pub prompt: String,
    pub final_text: String,
    pub outcomes: Vec<(String, bool)>,
    pub turns: usize,
}

/// Trigger condition for the post-task review hook: the feature must be opted
/// in, the run must have completed, it must not have consumed untrusted content,
/// and it must be genuinely multi-step (at least two successful tool calls or
/// at least two turns with at least one successful tool call).
pub fn should_distill(
    enabled: bool,
    completed: bool,
    untrusted_content_seen: bool,
    ok_tool_count: usize,
    turns: usize,
) -> bool {
    enabled
        && completed
        && !untrusted_content_seen
        && (ok_tool_count >= 2 || (turns >= 2 && ok_tool_count >= 1))
}

fn scrub_and_flatten(raw: &str, max_chars: usize) -> String {
    if looks_like_raw_secret(raw) {
        return String::new();
    }
    let scrubbed = crate::secrets::scrub_file_vault_secrets(raw);
    let flattened: String = scrubbed
        .chars()
        .map(|c| if c == '\n' || c == '\r' || c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect();
    let compact = flattened.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(max_chars).collect()
}

fn sanitize_tool_name(raw: &str) -> Option<String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(MAX_TOOL_NAME_CHARS)
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn derive_domain(outcomes: &[(String, bool)]) -> String {
    let has = |needle: &str| outcomes.iter().any(|(n, ok)| *ok && n == needle);
    if has("lsp_diagnostics") {
        "lsp-verified".to_string()
    } else if outcomes
        .iter()
        .any(|(n, ok)| *ok && (n == "mcp_call" || n.starts_with("mcp__")))
    {
        "mcp-workflow".to_string()
    } else if has("write_file") || has("edit_file") || has("apply_patch") {
        "code-edit".to_string()
    } else if has("run_command") {
        "cmd-verified".to_string()
    } else {
        "repo-analysis".to_string()
    }
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_end_matches('-').to_string();
    if trimmed.is_empty() {
        "general".to_string()
    } else {
        trimmed
    }
}

fn unique_ok_tools(outcomes: &[(String, bool)]) -> Vec<String> {
    let mut tools = Vec::new();
    for (name, ok) in outcomes {
        if !ok {
            continue;
        }
        if let Some(clean) = sanitize_tool_name(name) {
            if !tools.iter().any(|t| t == &clean) {
                tools.push(clean);
            }
        }
    }
    tools
}

fn build_skill_markdown(slug: &str, domain: &str, tools: &[String], prompt_summary: &str) -> String {
    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!("name: kova-auto-{slug}\n"));
    md.push_str(&format!(
        "description: Reusable workflow auto-distilled from a completed multi-step KOVA run for {domain} tasks. Review before relying on it.\n"
    ));
    md.push_str(SKILL_MANAGED_MARKER);
    md.push('\n');
    md.push_str("---\n\n");
    md.push_str(&format!("# {domain} workflow\n\n"));
    md.push_str("## Verified tools\n\n");
    for tool in tools {
        md.push_str(&format!("- `{tool}`\n"));
    }
    if !prompt_summary.is_empty() {
        md.push_str("\n## Task summary\n\n");
        md.push_str(&format!("- {prompt_summary}\n"));
    }
    md.chars().take(MAX_SKILL_BYTES).collect()
}

fn write_skill(base_dir: &Path, slug: &str, markdown: &str) -> Result<Option<&'static str>, String> {
    let dir = base_dir.join("skills").join(slug);
    fs::create_dir_all(&dir).map_err(|e| format!("create skill dir: {e}"))?;
    let target = dir.join("SKILL.md");
    match fs::read_to_string(&target) {
        Ok(existing) => {
            // Never overwrite a user-authored skill that lacks our marker.
            if !existing.contains(SKILL_MANAGED_MARKER) {
                return Ok(None);
            }
            if existing.trim() == markdown.trim() {
                return Ok(None);
            }
            atomic_write_bytes(&target, markdown.as_bytes())?;
            Ok(Some("updated"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            atomic_write_bytes(&target, markdown.as_bytes())?;
            Ok(Some("saved"))
        }
        Err(e) => Err(format!("read skill: {e}")),
    }
}

fn append_unique_line(path: &Path, line: &str) -> Result<Option<&'static str>, String> {
    let existing = fs::read_to_string(path).unwrap_or_default();
    let normalized_new = line.trim().to_ascii_lowercase();
    if existing
        .lines()
        .any(|l| l.trim().to_ascii_lowercase() == normalized_new)
    {
        return Ok(None);
    }
    let updated = if existing.trim().is_empty() {
        format!("{}\n", line.trim())
    } else {
        format!("{}\n{}\n", existing.trim_end(), line.trim())
    };
    if updated.len() > MAX_MEMORY_FILE_BYTES {
        return Err("memory file size limit reached".to_string());
    }
    atomic_write_bytes(path, updated.as_bytes())?;
    let action = if existing.trim().is_empty() { "saved" } else { "updated" };
    Ok(Some(action))
}

/// Extracts explicit, durable user preference statements from untrusted text.
fn extract_user_preferences(text: &str) -> Vec<String> {
    const MARKERS: &[&str] = &[
        "i prefer ",
        "i always ",
        "i never ",
        "always use ",
        "never use ",
        "my name is ",
        "remember that ",
        "please always ",
        "please never ",
    ];
    let mut prefs = Vec::new();
    for raw_line in text.split(['\n', '\r']) {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        for sentence in line.split(". ") {
            let trimmed = sentence.trim().trim_start_matches('-').trim();
            let lower = trimmed.to_ascii_lowercase();
            if !MARKERS.iter().any(|m| lower.contains(m)) {
                continue;
            }
            let clean = scrub_and_flatten(trimmed, MAX_LINE_CHARS);
            if clean.is_empty() {
                continue;
            }
            let normalized = clean.to_ascii_lowercase();
            if !prefs.iter().any(|p: &String| p.to_ascii_lowercase() == normalized) {
                prefs.push(clean);
            }
        }
    }
    prefs
}

/// Performs the deterministic post-task distillation into `req.base_dir`.
/// Returns the entries actually written; already-present equivalent content is
/// deduplicated and omitted.
pub fn run_distillation(req: &DistillRequest) -> DistillationOutcome {
    let ok_count = req.outcomes.iter().filter(|(_, ok)| *ok).count();
    if !should_distill(
        req.enabled,
        req.completed,
        req.untrusted_content_seen,
        ok_count,
        req.turns,
    ) {
        let reason = if !req.enabled {
            "disabled"
        } else if !req.completed {
            "run_incomplete"
        } else if req.untrusted_content_seen {
            "untrusted_content_seen"
        } else {
            "not_multi_step"
        };
        return DistillationOutcome {
            workspace_id: req.workspace_id.clone(),
            session_id: req.session_id.clone(),
            entries: Vec::new(),
            skipped_reason: Some(reason.to_string()),
        };
    }
    let mut entries = Vec::new();
    let tools = unique_ok_tools(&req.outcomes);
    let domain = derive_domain(&req.outcomes);
    let prompt_summary = scrub_and_flatten(&req.prompt, 120);

    if tools.len() >= 2 {
        let slug = format!("auto-{}-workflow", sanitize_slug(&domain));
        let markdown = build_skill_markdown(&slug, &domain, &tools, &prompt_summary);
        let target = req.base_dir.join("skills").join(&slug).join("SKILL.md");
        match write_skill(&req.base_dir, &slug, &markdown) {
            Ok(Some(action)) => entries.push(DistillationEntry {
                kind: "skill".into(),
                action: action.into(),
                title: format!("Skill {slug}"),
                path: target.display().to_string(),
            }),
            Ok(None) => {}
            Err(_) => {}
        }
    }

    if !tools.is_empty() {
        let line = if prompt_summary.is_empty() {
            format!("- [auto] Completed {domain} task with {}.", tools.join(", "))
        } else {
            format!("- [auto] {prompt_summary} (domain: {domain})")
        };
        let memory_path = req.base_dir.join("MEMORY.md");
        if let Ok(Some(action)) = append_unique_line(&memory_path, &line) {
            entries.push(DistillationEntry {
                kind: "memory".into(),
                action: action.into(),
                title: format!("Memory: {}", prompt_summary.chars().take(60).collect::<String>()),
                path: memory_path.display().to_string(),
            });
        }
    }

    let prefs = extract_user_preferences(&req.prompt);
    if !prefs.is_empty() {
        let user_path = req.base_dir.join("USER.md");
        for pref in prefs {
            let line = format!("- {pref}");
            if let Ok(Some(action)) = append_unique_line(&user_path, &line) {
                entries.push(DistillationEntry {
                    kind: "user".into(),
                    action: action.into(),
                    title: format!("Preference: {}", pref.chars().take(60).collect::<String>()),
                    path: user_path.display().to_string(),
                });
            }
        }
    }

    DistillationOutcome {
        workspace_id: req.workspace_id.clone(),
        session_id: req.session_id.clone(),
        entries,
        skipped_reason: None,
    }
}

fn record_and_notify(outcome: DistillationOutcome) {
    if outcome.entries.is_empty() {
        return;
    }
    let payload = json!({
        "workspaceId": outcome.workspace_id,
        "sessionId": outcome.session_id,
        "entries": outcome.entries,
        "ts": now_epoch_ms(),
    });
    if let Ok(mut recent) = recent_slot().lock() {
        recent.push(payload.clone());
        if recent.len() > MAX_RECENT_NOTIFICATIONS {
            let drop_n = recent.len() - MAX_RECENT_NOTIFICATIONS;
            recent.drain(0..drop_n);
        }
    }
    crate::events::publish(
        "post_task_distilled",
        "agent_engine",
        payload.clone(),
    );
    if let Some(app) = APP_HANDLE.get() {
        use tauri::Emitter;
        let _ = app.emit("post-task-distillation", &payload);
    }
}

/// Non-blocking entry point called from the engine's completion path.
pub fn maybe_schedule_distillation(req: DistillRequest) {
    let ok_count = req.outcomes.iter().filter(|(_, ok)| *ok).count();
    if !should_distill(
        req.enabled,
        req.completed,
        req.untrusted_content_seen,
        ok_count,
        req.turns,
    ) {
        return;
    }
    std::thread::spawn(move || {
        let outcome = run_distillation(&req);
        record_and_notify(outcome);
    });
}

#[tauri::command]
pub fn post_task_distillations_recent(limit: Option<usize>) -> Vec<Value> {
    let take = limit.unwrap_or(10).clamp(1, MAX_RECENT_NOTIFICATIONS);
    recent_slot()
        .lock()
        .map(|items| {
            let start = items.len().saturating_sub(take);
            items[start..].to_vec()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kova-post-task-{tag}-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn req(dir: &Path) -> DistillRequest {
        DistillRequest {
            base_dir: dir.to_path_buf(),
            enabled: true,
            completed: true,
            untrusted_content_seen: false,
            workspace_id: "ws1".into(),
            session_id: "sess1".into(),
            prompt: "Fix the failing test. I prefer pnpm over npm.".into(),
            final_text: "All tests pass.".into(),
            outcomes: vec![
                ("read_file".into(), true),
                ("edit_file".into(), true),
                ("run_command".into(), true),
            ],
            turns: 3,
        }
    }

    #[test]
    fn trigger_requires_opt_in_completion_trust_and_multi_step() {
        assert!(should_distill(true, true, false, 2, 1));
        assert!(should_distill(true, true, false, 1, 2));
        assert!(!should_distill(false, true, false, 2, 3));
        assert!(!should_distill(true, false, false, 2, 3));
        assert!(!should_distill(true, true, true, 2, 3));
        assert!(!should_distill(true, true, false, 1, 1));
        assert!(!should_distill(true, true, false, 0, 5));
    }

    #[test]
    fn distills_skill_memory_and_user_preference() {
        let dir = temp_dir("basic");
        let outcome = run_distillation(&req(&dir));
        assert!(outcome.skipped_reason.is_none());
        let kinds: Vec<&str> = outcome.entries.iter().map(|e| e.kind.as_str()).collect();
        assert!(kinds.contains(&"skill"));
        assert!(kinds.contains(&"memory"));
        assert!(kinds.contains(&"user"));

        let skill = fs::read_to_string(dir.join("skills/auto-code-edit-workflow/SKILL.md")).unwrap();
        assert!(skill.contains(SKILL_MANAGED_MARKER));
        assert!(skill.contains("`edit_file`"));
        let memory = fs::read_to_string(dir.join("MEMORY.md")).unwrap();
        assert!(memory.contains("Fix the failing test"));
        let user = fs::read_to_string(dir.join("USER.md")).unwrap();
        assert!(user.to_ascii_lowercase().contains("i prefer pnpm"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deduplicates_repeated_runs_and_updates_changed_managed_skill() {
        let dir = temp_dir("dedup");
        let first = run_distillation(&req(&dir));
        assert!(!first.entries.is_empty());

        let second = run_distillation(&req(&dir));
        assert!(second.entries.is_empty(), "repeat run should write nothing new");

        let mut changed = req(&dir);
        changed.outcomes.push(("write_file".into(), true));
        let third = run_distillation(&changed);
        assert!(third.entries.iter().any(|e| e.kind == "skill" && e.action == "updated"));
        assert!(!third.entries.iter().any(|e| e.kind == "memory"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_untrusted_incomplete_and_user_authored_skills() {
        let dir = temp_dir("safety");
        let mut untrusted = req(&dir);
        untrusted.untrusted_content_seen = true;
        let out = run_distillation(&untrusted);
        assert!(out.entries.is_empty());
        assert_eq!(out.skipped_reason.as_deref(), Some("untrusted_content_seen"));
        assert!(!dir.join("MEMORY.md").exists());

        // A pre-existing skill without our marker is never overwritten.
        let user_skill_dir = dir.join("skills/auto-code-edit-workflow");
        fs::create_dir_all(&user_skill_dir).unwrap();
        fs::write(user_skill_dir.join("SKILL.md"), "my own skill").unwrap();
        let out = run_distillation(&req(&dir));
        assert!(!out.entries.iter().any(|e| e.kind == "skill"));
        assert_eq!(
            fs::read_to_string(user_skill_dir.join("SKILL.md")).unwrap(),
            "my own skill"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scrubs_secret_like_content_from_generated_entries() {
        let dir = temp_dir("secrets");
        let mut r = req(&dir);
        r.prompt = "I prefer token ghp_abcdefghijklmnopqrstuvwxyz0123456789".into();
        let out = run_distillation(&r);
        let memory = fs::read_to_string(dir.join("MEMORY.md")).unwrap_or_default();
        let user = fs::read_to_string(dir.join("USER.md")).unwrap_or_default();
        assert!(!memory.contains("ghp_"));
        assert!(!user.contains("ghp_"));
        assert!(!out.entries.iter().any(|e| e.path.contains("..")));
        let _ = fs::remove_dir_all(&dir);
    }
}
