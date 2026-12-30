use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

static NEXT_GEN: AtomicU64 = AtomicU64::new(1);

const MAX_CONCURRENT_PTYS: usize = 16;
const MAX_PTY_WRITE_BYTES: usize = 256 * 1024;

/// Environment variable names/prefixes blocked from renderer-supplied env maps.
const BLOCKED_ENV_PREFIXES: &[&str] = &["LD_", "DYLD_", "PYTHON", "PERL5", "GIT_"];
const BLOCKED_ENV_NAMES: &[&str] = &[
    "PATH",
    "BASH_ENV",
    "ENV",
    "IFS",
    "PROMPT_COMMAND",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "RUBYOPT",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "RUSTC_WRAPPER",
    "CARGO_BUILD_RUSTC_WRAPPER",
    "SHELL",
    "ZDOTDIR",
    "HOME",
    "XDG_CONFIG_HOME",
    "PATHEXT",
    "COMSPEC",
    "ELECTRON_RUN_AS_NODE",
    "GLIBC_TUNABLES",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
];

fn env_key_allowed(key: &str, value: &str) -> bool {
    if key.is_empty() || key.contains('\0') || value.contains('\0') || key.contains('=') {
        return false;
    }
    let upper = key.to_ascii_uppercase();
    !BLOCKED_ENV_PREFIXES.iter().any(|p| upper.starts_with(p))
        && !BLOCKED_ENV_NAMES.contains(&upper.as_str())
}

fn valid_pty_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'/'))
}

fn expand_tilde(input: &str) -> PathBuf {
    if let Some(rest) = input.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if input == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    PathBuf::from(input)
}

fn reap_in_background(mut child: Box<dyn portable_pty::Child + Send>) {
    std::thread::spawn(move || {
        let _ = child.kill();
        let _ = child.wait();
    });
}

struct PtySession {
    generation: u64,
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn portable_pty::Child + Send>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

impl PtyManager {
    /// Kills and reaps all live PTY sessions (called on app exit).
    pub fn kill_all(&self) {
        let drained: Vec<PtySession> = match self.sessions.lock() {
            Ok(mut map) => map.drain().map(|(_, s)| s).collect(),
            Err(_) => return,
        };
        for mut s in drained {
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.kill_all();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOptions {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitPayload {
    pub id: String,
    pub exit_code: Option<u32>,
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    manager: State<'_, PtyManager>,
    opts: SpawnOptions,
) -> Result<serde_json::Value, String> {
    if !valid_pty_id(&opts.id) || opts.command.trim().is_empty() {
        return Err("invalid pty id or empty command".to_string());
    }

    {
        let map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
        if !map.contains_key(&opts.id) && map.len() >= MAX_CONCURRENT_PTYS {
            return Err(format!(
                "maximum concurrent PTY limit ({MAX_CONCURRENT_PTYS}) reached"
            ));
        }
    }

    let resolved_cwd = if let Some(ref cwd) = opts.cwd {
        let p = expand_tilde(cwd.trim());
        if !Path::new(&p).is_dir() {
            return Err(format!("working directory does not exist: {}", p.display()));
        }
        Some(p)
    } else {
        None
    };

    let pty_system = native_pty_system();
    let size = PtySize {
        rows: opts.rows.unwrap_or(24).max(1),
        cols: opts.cols.unwrap_or(80).max(1),
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = pty_system
        .openpty(size)
        .map_err(|e| format!("openpty failed: {e}"))?;

    let mut cmd = CommandBuilder::new(&opts.command);
    for arg in &opts.args {
        cmd.arg(arg);
    }
    if let Some(ref cwd) = resolved_cwd {
        cmd.cwd(cwd);
    }
    for (k, v) in crate::util::sanitized_appimage_env() {
        match v {
            Some(clean) => cmd.env(k, clean),
            None => cmd.env_remove(k),
        }
    }
    let inherited_term = std::env::var("TERM").unwrap_or_default();
    if inherited_term.trim().is_empty() || inherited_term.eq_ignore_ascii_case("dumb") {
        cmd.env("TERM", "xterm-256color");
    }
    for (k, v) in &opts.env {
        if env_key_allowed(k, v) {
            cmd.env(k, v);
        }
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn_command failed: {e}"))?;
    drop(pair.slave);

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            reap_in_background(child);
            return Err(format!("clone reader failed: {e}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => Arc::new(Mutex::new(w)),
        Err(e) => {
            reap_in_background(child);
            return Err(format!("take writer failed: {e}"));
        }
    };

    let id = opts.id.clone();
    let my_gen = NEXT_GEN.fetch_add(1, Ordering::Relaxed);
    let replaced = {
        let mut map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
        map.insert(
            id.clone(),
            PtySession {
                generation: my_gen,
                master: pair.master,
                writer,
                child,
            },
        )
    };
    // Reap replaced session asynchronously so command threads never block.
    if let Some(old) = replaced {
        reap_in_background(old.child);
    }

    let app_for_reader = app.clone();
    let id_for_reader = id.clone();
    let sessions_for_exit = manager.sessions.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    carry.extend_from_slice(&buf[..n]);
                    loop {
                        match std::str::from_utf8(&carry) {
                            Ok(s) => {
                                if !s.is_empty() {
                                    let _ = app_for_reader
                                        .emit(&format!("pty:data:{id_for_reader}"), s.to_string());
                                }
                                carry.clear();
                                break;
                            }
                            Err(e) => {
                                let valid = e.valid_up_to();
                                if valid > 0 {
                                    if let Ok(s) = std::str::from_utf8(&carry[..valid]) {
                                        let _ = app_for_reader.emit(
                                            &format!("pty:data:{id_for_reader}"),
                                            s.to_string(),
                                        );
                                    }
                                    carry.drain(..valid);
                                }
                                if let Some(err_len) = e.error_len() {
                                    let _ = app_for_reader.emit(
                                        &format!("pty:data:{id_for_reader}"),
                                        "\u{FFFD}".to_string(),
                                    );
                                    carry.drain(..err_len);
                                } else {
                                    break;
                                }
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if !carry.is_empty() {
            let chunk = String::from_utf8_lossy(&carry).to_string();
            let _ = app_for_reader.emit(&format!("pty:data:{id_for_reader}"), chunk);
        }
        // Only remove and emit exit if WE are still the active generation for this id.
        let removed = sessions_for_exit.lock().ok().and_then(|mut map| {
            if map.get(&id_for_reader).is_some_and(|s| s.generation == my_gen) {
                map.remove(&id_for_reader)
            } else {
                None
            }
        });
        if let Some(mut session) = removed {
            let exit_code = session.child.wait().ok().map(|st| st.exit_code());
            let _ = app_for_reader.emit(
                &format!("pty:exit:{id_for_reader}"),
                PtyExitPayload {
                    id: id_for_reader,
                    exit_code,
                },
            );
        }
    });

    Ok(serde_json::json!({ "ok": true, "id": id }))
}

fn check_pty_write_size(len: usize) -> Result<(), String> {
    if len > MAX_PTY_WRITE_BYTES {
        return Err(format!(
            "pty write exceeds maximum size ({MAX_PTY_WRITE_BYTES} bytes)"
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn pty_write(manager: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    check_pty_write_size(data.len())?;
    // Clone per-session writer Arc and release global map lock before blocking write.
    let writer = {
        let map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
        map.get(&id)
            .ok_or_else(|| format!("unknown pty id: {id}"))?
            .writer
            .clone()
    };
    let mut w = writer.lock().map_err(|_| "pty writer lock poisoned")?;
    w.write_all(data.as_bytes())
        .map_err(|e| format!("pty write failed: {e}"))?;
    w.flush().map_err(|e| format!("pty flush failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn pty_resize(
    manager: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if cols == 0 || rows == 0 {
        return Err("cols and rows must be >= 1".to_string());
    }
    let map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
    let session = map
        .get(&id)
        .ok_or_else(|| format!("unknown pty id: {id}"))?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("pty resize failed: {e}"))
}

#[tauri::command]
pub fn pty_kill(manager: State<'_, PtyManager>, id: String) -> Result<bool, String> {
    let removed = {
        let mut map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
        map.remove(&id)
    };
    if let Some(session) = removed {
        reap_in_background(session.child);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub fn pty_list(manager: State<'_, PtyManager>) -> Result<Vec<String>, String> {
    let map = manager.sessions.lock().map_err(|_| "pty lock poisoned")?;
    Ok(map.keys().cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pty_write_rejects_oversize_payload() {
        assert!(check_pty_write_size(MAX_PTY_WRITE_BYTES).is_ok());
        assert!(check_pty_write_size(MAX_PTY_WRITE_BYTES + 1).is_err());
    }

    #[test]
    fn blocked_env_names_include_wave3_entries() {
        for name in [
            "NODE_EXTRA_CA_CERTS",
            "CURL_CA_BUNDLE",
            "REQUESTS_CA_BUNDLE",
            "SSL_CERT_DIR",
            "CARGO_BUILD_RUSTC_WRAPPER",
            "NO_PROXY",
            "XDG_CONFIG_HOME",
            "PATHEXT",
            "COMSPEC",
        ] {
            assert!(!env_key_allowed(name, "1"), "{name} must be blocked");
        }
    }
}
