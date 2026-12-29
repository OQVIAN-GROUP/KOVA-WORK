use crate::util::{
    hive_root, json_shape_name, no_window, read_json_capped, require_json_object,
    write_json_atomic,
};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_REPLAY_EVENTS: usize = 1000;

static ROUTINES_LOCK: Mutex<()> = Mutex::new(());
static REPLAY_LOCK: Mutex<()> = Mutex::new(());

fn read_json_file(path: &Path, fallback: Value) -> Result<Value, String> {
    read_json_capped(path, MAX_JSON_BYTES, fallback)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffSummary {
    pub ok: bool,
    pub cwd: String,
    pub status: String,
    pub diff: String,
    pub truncated: bool,
}

/// Safe read-only git status + diff for the Live Diff tab in the Output drawer.
#[tauri::command]
pub async fn git_diff_summary(cwd: Option<String>) -> Result<GitDiffSummary, String> {
    crate::util::run_blocking(move || git_diff_summary_blocking(cwd)).await
}

fn git_diff_summary_blocking(cwd: Option<String>) -> Result<GitDiffSummary, String> {
    let dir = if let Some(ref raw) = cwd {
        let trimmed = raw.trim();
        let p = PathBuf::from(trimmed);
        if p.is_dir() {
            p
        } else {
            return Err(format!("invalid cwd directory: {trimmed}"));
        }
    } else {
        std::env::current_dir().map_err(|e| format!("cwd error: {e}"))?
    };

    let status_out = no_window(Command::new("git"))
        .args(["status", "--short"])
        .current_dir(&dir)
        .output();

    let status = match status_out {
        Ok(out) if out.status.success() => {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
        Ok(out) => {
            return Ok(GitDiffSummary {
                ok: false,
                cwd: dir.to_string_lossy().to_string(),
                status: String::from_utf8_lossy(&out.stderr).trim().to_string(),
                diff: String::new(),
                truncated: false,
            });
        }
        Err(e) => return Err(format!("git not available: {e}")),
    };

    let diff_out = no_window(Command::new("git"))
        .args(["diff", "HEAD", "--no-color", "--"])
        .current_dir(&dir)
        .output()
        .map_err(|e| format!("git diff failed: {e}"))?;

    let mut raw_diff = if diff_out.status.success() {
        String::from_utf8_lossy(&diff_out.stdout).to_string()
    } else {
        let cached = no_window(Command::new("git"))
            .args(["diff", "--cached", "--no-color", "--"])
            .current_dir(&dir)
            .output()
            .map_err(|e| format!("git diff --cached failed: {e}"))?;
        let fallback = no_window(Command::new("git"))
            .args(["diff", "--no-color", "--"])
            .current_dir(&dir)
            .output()
            .map_err(|e| format!("git diff failed: {e}"))?;
        if !fallback.status.success() {
            return Ok(GitDiffSummary {
                ok: false,
                cwd: dir.to_string_lossy().to_string(),
                status: String::from_utf8_lossy(&fallback.stderr).trim().to_string(),
                diff: String::new(),
                truncated: false,
            });
        }
        let mut combined = if cached.status.success() {
            String::from_utf8_lossy(&cached.stdout).to_string()
        } else {
            String::new()
        };
        let unstaged = String::from_utf8_lossy(&fallback.stdout);
        if !combined.is_empty() && !unstaged.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&unstaged);
        combined
    };

    let mut truncated = raw_diff.len() > MAX_DIFF_BYTES;
    if !truncated {
        let untracked_out = no_window(Command::new("git"))
            .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
            .current_dir(&dir)
            .output()
            .map_err(|e| format!("git status failed: {e}"))?;
        if untracked_out.status.success() {
            for record in untracked_out.stdout.split(|byte| *byte == 0) {
                if raw_diff.len() >= MAX_DIFF_BYTES {
                    truncated = true;
                    break;
                }
                if record.len() < 4 || &record[..2] != b"??" {
                    continue;
                }
                let relative = String::from_utf8_lossy(&record[3..]).replace('\\', "/");
                if relative.is_empty() {
                    continue;
                }
                match untracked_file_diff(&dir, &relative) {
                    UntrackedDiff::Content(pseudo) => {
                        if !raw_diff.is_empty() && !raw_diff.ends_with('\n') {
                            raw_diff.push('\n');
                        }
                        raw_diff.push_str(&pseudo);
                        raw_diff.push('\n');
                    }
                    UntrackedDiff::TooLarge => {
                        truncated = true;
                    }
                    UntrackedDiff::Skipped => {}
                }
            }
        }
    }

    if raw_diff.len() > MAX_DIFF_BYTES {
        truncated = true;
    }
    let diff = if truncated && raw_diff.len() > MAX_DIFF_BYTES {
        let end = raw_diff.floor_char_boundary(MAX_DIFF_BYTES);
        raw_diff[..end].to_string()
    } else {
        raw_diff
    };

    Ok(GitDiffSummary {
        ok: true,
        cwd: dir.to_string_lossy().to_string(),
        status,
        diff,
        truncated,
    })
}

enum UntrackedDiff {
    Content(String),
    TooLarge,
    Skipped,
}

fn untracked_file_diff(dir: &Path, relative: &str) -> UntrackedDiff {
    let path = dir.join(relative);
    let Ok(metadata) = std::fs::symlink_metadata(&path) else {
        return UntrackedDiff::Skipped;
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return UntrackedDiff::Skipped;
    }

    let Ok(file) = std::fs::File::open(&path) else {
        return UntrackedDiff::Skipped;
    };
    let mut bytes = Vec::new();
    use std::io::Read;
    if file
        .take((MAX_DIFF_BYTES as u64) + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return UntrackedDiff::Skipped;
    }
    if bytes.len() > MAX_DIFF_BYTES {
        return UntrackedDiff::TooLarge;
    }
    if bytes.contains(&0) {
        return UntrackedDiff::Skipped;
    }
    let text = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
    let lines: Vec<&str> = text.split('\n').collect();
    let line_count = if text.is_empty() {
        0
    } else if text.ends_with('\n') {
        lines.len().saturating_sub(1)
    } else {
        lines.len()
    };

    let mut diff = format!(
        "diff --git a/{0} b/{0}\nnew file mode 100644\n--- /dev/null\n+++ b/{0}\n",
        relative
    );
    if line_count > 0 {
        diff.push_str(&format!("@@ -0,0 +1,{} @@\n", line_count));
        let content_lines: Vec<&str> = text.split('\n').collect();
        for (index, line) in content_lines.iter().enumerate() {
            if index + 1 == content_lines.len() && text.ends_with('\n') {
                break;
            }
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
        }
    }
    UntrackedDiff::Content(diff)
}

/// Reads scheduled routines from `<hive>/routines.json`.
#[tauri::command]
pub fn routines_read() -> Result<Value, String> {
    let _g = ROUTINES_LOCK.lock().map_err(|_| "routines lock poisoned")?;
    let path = hive_root()?.join("routines.json");
    let val = read_json_file(&path, serde_json::json!({ "routines": [] }))?;
    require_json_object(&val, &path)?;
    if let Some(routines) = val.get("routines") {
        if routines.as_array().is_none() {
            return Err(format!(
                "Invalid JSON shape in {}: \"routines\" must be an array, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                json_shape_name(routines)
            ));
        }
    }
    Ok(val)
}

/// Atomically writes scheduled routines to `<hive>/routines.json`.
#[tauri::command]
pub fn routines_write(payload: Value) -> Result<Value, String> {
    if payload.as_object().is_none() {
        return Err(format!(
            "Invalid routines.json payload: expected object, got {}; refusing to write it",
            json_shape_name(&payload)
        ));
    }
    if let Some(routines) = payload.get("routines") {
        if routines.as_array().is_none() {
            return Err(format!(
                "Invalid routines.json payload: \"routines\" must be an array, got {}; refusing to write it",
                json_shape_name(routines)
            ));
        }
    }
    let _g = ROUTINES_LOCK.lock().map_err(|_| "routines lock poisoned")?;
    let path = hive_root()?.join("routines.json");
    write_json_atomic(&path, &payload, MAX_JSON_BYTES)?;
    Ok(payload)
}

/// Reads session replay timeline events from `<hive>/replay.json`.
#[tauri::command]
pub fn replay_read() -> Result<Value, String> {
    let _g = REPLAY_LOCK.lock().map_err(|_| "replay lock poisoned")?;
    let path = hive_root()?.join("replay.json");
    let val = read_json_file(&path, serde_json::json!({ "events": [] }))?;
    require_json_object(&val, &path)?;
    if let Some(events) = val.get("events") {
        if events.as_array().is_none() {
            return Err(format!(
                "Invalid JSON shape in {}: \"events\" must be an array, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                json_shape_name(events)
            ));
        }
    }
    Ok(val)
}

/// Appends one event to `<hive>/replay.json`, capped at the last 1000 events.
#[tauri::command]
pub fn replay_append(event: Value) -> Result<Value, String> {
    let _g = REPLAY_LOCK.lock().map_err(|_| "replay lock poisoned")?;
    let path = hive_root()?.join("replay.json");
    let mut doc = read_json_file(&path, serde_json::json!({ "events": [] }))?;
    let doc_shape = json_shape_name(&doc);
    let arr = doc
        .as_object_mut()
        .ok_or_else(|| {
            format!(
                "Invalid JSON shape in {}: expected object, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                doc_shape
            )
        })?
        .entry("events")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| {
            format!(
                "Invalid JSON shape in {}: \"events\" must be an array; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display()
            )
        })?;
    arr.push(event);
    if arr.len() > MAX_REPLAY_EVENTS {
        let drop_n = arr.len() - MAX_REPLAY_EVENTS;
        arr.drain(0..drop_n);
    }
    write_json_atomic(&path, &doc, MAX_JSON_BYTES)?;
    Ok(doc)
}

#[cfg(test)]
mod git_diff_summary_tests {
    use super::git_diff_summary_blocking;
    use std::fs;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_repo(name: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("kova-{name}-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let output = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn git_diff_summary_includes_untracked_text_files() {
        let dir = temp_repo("diff-untracked");
        git(&dir, &["init"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        git(&dir, &["config", "user.name", "KOVA Test"]);
        fs::write(dir.join("tracked.txt"), "before\n").unwrap();
        git(&dir, &["add", "tracked.txt"]);
        git(&dir, &["commit", "-m", "initial"]);
        fs::write(dir.join("tracked.txt"), "after\n").unwrap();
        fs::write(dir.join("new-file.txt"), "hello\nworld\n").unwrap();

        let summary = git_diff_summary_blocking(Some(dir.to_string_lossy().to_string())).unwrap();
        assert!(summary.ok);
        assert!(summary.diff.contains("diff --git a/tracked.txt b/tracked.txt"));
        assert!(summary.diff.contains("diff --git a/new-file.txt b/new-file.txt"));
        assert!(summary.diff.contains("+hello"));
        assert!(summary.diff.contains("+world"));
        assert!(summary.status.contains("tracked.txt"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn git_diff_summary_skips_binary_untracked_files() {
        let dir = temp_repo("diff-binary");
        git(&dir, &["init"]);
        fs::write(dir.join("image.bin"), [0, 1, 2, 3]).unwrap();

        let summary = git_diff_summary_blocking(Some(dir.to_string_lossy().to_string())).unwrap();
        assert!(summary.ok);
        assert!(!summary.diff.contains("image.bin"));
        assert!(summary.status.contains("?? image.bin"));

        let _ = fs::remove_dir_all(dir);
    }
    #[test]
    fn git_diff_summary_skips_untracked_symlinks() {
        let dir = temp_repo("diff-symlink");
        git(&dir, &["init"]);
        fs::write(dir.join("outside.txt"), "do not expose\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(dir.join("outside.txt"), dir.join("linked.txt")).unwrap();
        }

        let summary = git_diff_summary_blocking(Some(dir.to_string_lossy().to_string())).unwrap();
        assert!(summary.ok);
        #[cfg(unix)]
        assert!(!summary.diff.contains("linked.txt"));

        let _ = fs::remove_dir_all(dir);
    }
}
