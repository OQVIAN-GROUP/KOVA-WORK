//! 1-Click OAuth Provider Onboarding (OpenRouter PKCE & GitHub Device Flow).
//!
//! Zero new dependencies: uses `getrandom`, `sha2`, `base64`, `reqwest::blocking`,
//! and a loopback-only ephemeral `TcpListener` on `127.0.0.1:0`.
//! Raw API keys and OAuth tokens are written straight into the encrypted Secret
//! Vault (`crate::secrets::write_secret_internal`) and are never logged or
//! returned over IPC.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const OPENROUTER_KEY_SECRET: &str = "openrouter_api_key";
const GITHUB_TOKEN_SECRET: &str = "GITHUB_TOKEN";

/// Default upstream base URL for the OpenRouter PKCE token exchange.
const OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";
/// Default upstream base URL for the GitHub device flow endpoints.
pub(crate) const GITHUB_BASE_URL: &str = "https://github.com";

#[derive(Clone, Debug)]
struct OAuthStatus {
    state: String,
    secret_name: Option<String>,
    error: Option<String>,
}

impl Default for OAuthStatus {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            secret_name: None,
            error: None,
        }
    }
}

fn openrouter_state() -> &'static Mutex<OAuthStatus> {
    static STATE: OnceLock<Mutex<OAuthStatus>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(OAuthStatus::default()))
}

/// Generates a `(code_verifier, code_challenge)` pair for OAuth 2.0 PKCE (`S256`).
pub(crate) fn generate_pkce_pair() -> Result<(String, String), String> {
    let mut random_bytes = [0u8; 32];
    getrandom::getrandom(&mut random_bytes)
        .map_err(|e| format!("Failed generating PKCE entropy: {e}"))?;
    let verifier = URL_SAFE_NO_PAD.encode(random_bytes);
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(hasher.finalize());
    Ok((verifier, challenge))
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(10 + b - b'a'),
        b'A'..=b'F' => Some(10 + b - b'A'),
        _ => None,
    }
}

/// Builds the OpenRouter PKCE authorization URL.
pub(crate) fn build_openrouter_auth_url(callback_url: &str, code_challenge: &str) -> String {
    format!(
        "https://openrouter.ai/auth?callback_url={}&code_challenge={}&code_challenge_method=S256",
        percent_encode(callback_url),
        percent_encode(code_challenge)
    )
}

/// Extracts `(code, state)` from an HTTP GET callback request line.
pub(crate) fn parse_oauth_callback_code(request_line: &str) -> Option<(Option<String>, Option<String>)> {
    if request_line.len() > 4096 {
        return None;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?;
    if !method.eq_ignore_ascii_case("GET") {
        return None;
    }
    let (path, query) = target.split_once('?')?;
    if path != "/callback" {
        return None;
    }
    let mut code = None;
    let mut state = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            match k {
                "code" => code = Some(percent_decode(v)),
                "state" => state = Some(percent_decode(v)),
                _ => {}
            }
        }
    }
    Some((code, state))
}

fn open_system_browser(url: &str) -> bool {
    if cfg!(target_os = "macos") {
        crate::util::no_window(Command::new("open"))
            .arg(url)
            .spawn()
            .is_ok()
    } else if cfg!(target_os = "windows") {
        crate::util::no_window(Command::new("cmd"))
            .args(["/C", "start", "", url])
            .spawn()
            .is_ok()
    } else {
        crate::util::no_window(Command::new("xdg-open"))
            .arg(url)
            .spawn()
            .is_ok()
    }
}

fn exchange_openrouter_code(code: &str, verifier: &str, base_url: &str) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed building HTTP client: {e}"))?;
    let base = if base_url.is_empty() {
        OPENROUTER_BASE_URL
    } else {
        base_url
    };
    let payload = json!({
        "code": code,
        "code_verifier": verifier,
        "code_challenge_method": "S256"
    })
    .to_string();
    let resp = client
        .post(format!("{base}/auth/keys"))
        .header("Content-Type", "application/json")
        .body(payload)
        .send()
        .map_err(|e| format!("OpenRouter token exchange failed: {e}"))?;
    let status = resp.status();
    let raw = resp
        .text()
        .map_err(|e| format!("Invalid OpenRouter token response ({status}): {e}"))?;
    let body: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid OpenRouter token JSON ({status}): {e}"))?;
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(Value::as_str)
            .unwrap_or("token exchange rejected");
        return Err(format!("OpenRouter OAuth failed ({status}): {msg}"));
    }
    let key = body
        .get("key")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "OpenRouter response missing API key".to_string())?;
    Ok(key.to_string())
}

fn wait_for_loopback_code(listener: TcpListener, timeout: Duration) -> Result<String, String> {
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed setting listener non-blocking: {e}"))?;
    let start = Instant::now();
    loop {
        if start.elapsed() >= timeout {
            return Err("Timed out waiting for OAuth browser callback".into());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5).min(timeout.saturating_sub(start.elapsed()))));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
                let mut line = String::new();
                let parsed = stream.try_clone().ok().and_then(|reader| {
                    BufReader::new(reader).take(4097).read_line(&mut line).ok()?;
                    parse_oauth_callback_code(&line)
                });
                let code = parsed.and_then(|(code, _)| code).filter(|s| !s.trim().is_empty());
                let (status, body) = if code.is_some() {
                    ("200 OK", "<h2>Connected to KOVA</h2><p>You may close this tab.</p>")
                } else {
                    ("400 Bad Request", "<h2>Invalid OAuth callback</h2>")
                };
                let resp = format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(resp.as_bytes());
                if let Some(code) = code {
                    return Ok(code);
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(format!("OAuth callback accept failed: {e}")),
        }
    }
}

/// Runs the OpenRouter OAuth PKCE flow synchronously (used by `kova login openrouter`).
pub fn openrouter_oauth_login(open_browser: bool, timeout_secs: u64) -> Result<Value, String> {
    let (verifier, challenge) = generate_pkce_pair()?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed binding loopback OAuth port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading loopback port: {e}"))?
        .port();
    let callback_url = format!("http://127.0.0.1:{port}/callback");
    let auth_url = build_openrouter_auth_url(&callback_url, &challenge);
    if open_browser {
        let _ = open_system_browser(&auth_url);
    }
    eprintln!("Open this URL to authorize OpenRouter:\n{auth_url}");
    let code = wait_for_loopback_code(listener, Duration::from_secs(timeout_secs.clamp(30, 300)))?;
    let key = exchange_openrouter_code(&code, &verifier, OPENROUTER_BASE_URL)?;
    crate::secrets::write_secret_internal(OPENROUTER_KEY_SECRET, &key)?;
    Ok(json!({
        "ok": true,
        "provider": "openrouter",
        "secretName": OPENROUTER_KEY_SECRET,
    }))
}

#[tauri::command]
pub fn oauth_openrouter_start() -> Result<Value, String> {
    let (verifier, challenge) = generate_pkce_pair()?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed binding loopback OAuth port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading loopback port: {e}"))?
        .port();
    let callback_url = format!("http://127.0.0.1:{port}/callback");
    let auth_url = build_openrouter_auth_url(&callback_url, &challenge);
    if let Ok(mut st) = openrouter_state().lock() {
        *st = OAuthStatus {
            state: "pending".to_string(),
            secret_name: None,
            error: None,
        };
    }
    let _ = open_system_browser(&auth_url);
    std::thread::spawn(move || {
        let outcome = wait_for_loopback_code(listener, Duration::from_secs(180))
            .and_then(|code| exchange_openrouter_code(&code, &verifier, OPENROUTER_BASE_URL))
            .and_then(|key| {
                crate::secrets::write_secret_internal(OPENROUTER_KEY_SECRET, &key)?;
                Ok(OPENROUTER_KEY_SECRET.to_string())
            });
        if let Ok(mut st) = openrouter_state().lock() {
            match outcome {
                Ok(secret_name) => {
                    *st = OAuthStatus {
                        state: "completed".to_string(),
                        secret_name: Some(secret_name),
                        error: None,
                    };
                }
                Err(e) => {
                    *st = OAuthStatus {
                        state: "failed".to_string(),
                        secret_name: None,
                        error: Some(e),
                    };
                }
            }
        }
    });
    Ok(json!({
        "authUrl": auth_url,
        "callbackUrl": callback_url,
        "state": "pending",
    }))
}

#[tauri::command]
pub fn oauth_openrouter_status() -> Value {
    let st = openrouter_state()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    json!({
        "state": st.state,
        "secretName": st.secret_name,
        "error": st.error,
    })
}

fn resolve_github_client_id(client_id: Option<String>) -> Result<String, String> {
    client_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("KOVA_GITHUB_OAUTH_CLIENT_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            "Missing GitHub OAuth client id. Pass client_id or set KOVA_GITHUB_OAUTH_CLIENT_ID."
                .to_string()
        })
}

#[tauri::command]
pub async fn oauth_github_device_start(client_id: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        oauth_github_device_start_blocking(client_id, GITHUB_BASE_URL)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn oauth_github_device_start_blocking(client_id: Option<String>, base_url: &str) -> Result<Value, String> {
    let cid = resolve_github_client_id(client_id)?;
    let base = if base_url.is_empty() { GITHUB_BASE_URL } else { base_url };
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Failed building HTTP client: {e}"))?;
    let resp = client
        .post(format!("{base}/login/device/code"))
        .header("Accept", "application/json")
        .form(&[("client_id", cid.as_str()), ("scope", "read:user")])
        .send()
        .map_err(|e| format!("GitHub device flow start failed: {e}"))?;
    let raw = resp
        .text()
        .map_err(|e| format!("Invalid GitHub device response: {e}"))?;
    let body: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid GitHub device JSON: {e}"))?;
    let device_code = body
        .get("device_code")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub response missing device_code".to_string())?;
    let user_code = body
        .get("user_code")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub response missing user_code".to_string())?;
    let verification_uri = body
        .get("verification_uri")
        .and_then(Value::as_str)
        .unwrap_or("https://github.com/login/device");
    Ok(json!({
        "deviceCode": device_code,
        "userCode": user_code,
        "verificationUri": verification_uri,
        "expiresIn": body.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
        "interval": body.get("interval").and_then(Value::as_u64).unwrap_or(5),
    }))
}

#[tauri::command]
pub async fn oauth_github_device_poll(client_id: Option<String>, device_code: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        oauth_github_device_poll_blocking(client_id, device_code, GITHUB_BASE_URL)
    })
        .await
        .map_err(|e| e.to_string())?
}

pub fn oauth_github_device_poll_blocking(
    client_id: Option<String>,
    device_code: String,
    base_url: &str,
) -> Result<Value, String> {
    oauth_github_device_poll_inner(client_id, device_code, base_url, true)
}

fn oauth_github_device_poll_inner(
    client_id: Option<String>,
    device_code: String,
    base_url: &str,
    persist_secret: bool,
) -> Result<Value, String> {
    let cid = resolve_github_client_id(client_id)?;
    let base = if base_url.is_empty() { GITHUB_BASE_URL } else { base_url };
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Failed building HTTP client: {e}"))?;
    let resp = client
        .post(format!("{base}/login/oauth/access_token"))
        .header("Accept", "application/json")
        .form(&[
            ("client_id", cid.as_str()),
            ("device_code", device_code.as_str()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .map_err(|e| format!("GitHub device flow poll failed: {e}"))?;
    let raw = resp
        .text()
        .map_err(|e| format!("Invalid GitHub poll response: {e}"))?;
    let body: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid GitHub poll JSON: {e}"))?;
    if let Some(token) = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        if persist_secret {
            crate::secrets::write_secret_internal(GITHUB_TOKEN_SECRET, token)?;
        }
        return Ok(json!({
            "state": "completed",
            "secretName": GITHUB_TOKEN_SECRET,
        }));
    }
    let err_code = body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("authorization_pending");
    let state = if matches!(err_code, "authorization_pending" | "slow_down") {
        "pending"
    } else {
        "failed"
    };
    Ok(json!({
        "state": state,
        "error": err_code,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::thread;

    #[test]
    fn pkce_pair_is_valid_s256_and_url_safe() {
        let (verifier, challenge) = generate_pkce_pair().unwrap();
        assert!(verifier.len() >= 43);
        assert!(verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')));
        let mut h = Sha256::new();
        h.update(verifier.as_bytes());
        assert_eq!(URL_SAFE_NO_PAD.encode(h.finalize()), challenge);
    }

    #[test]
    fn loopback_ignores_unrelated_requests_until_callback() {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let worker = std::thread::spawn(move || wait_for_loopback_code(listener, Duration::from_secs(5)));
        for (request, expected) in [
            ("GET /other?code=wrong HTTP/1.1\r\n\r\n", "400"),
            ("GET /callback?code=right HTTP/1.1\r\n\r\n", "200"),
        ] {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(request.as_bytes()).unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            assert!(response.contains(expected));
        }
        assert_eq!(worker.join().unwrap().unwrap(), "right");
    }

    #[test]
    fn parse_oauth_callback_code_extracts_code_and_rejects_bad_lines() {
        let (code, state) =
            parse_oauth_callback_code("GET /callback?code=abc%2B123&state=xyz HTTP/1.1\r\n")
                .unwrap();
        assert_eq!(code.as_deref(), Some("abc+123"));
        assert_eq!(state.as_deref(), Some("xyz"));
        assert!(parse_oauth_callback_code("POST /callback?code=abc HTTP/1.1").is_none());
        assert!(parse_oauth_callback_code("GET /noquery HTTP/1.1").is_none());
    }

    #[test]
    fn build_openrouter_auth_url_encodes_callback_and_challenge() {
        let url = build_openrouter_auth_url("http://127.0.0.1:4321/callback", "chal_1-2");
        assert!(url.starts_with("https://openrouter.ai/auth?"));
        assert!(url.contains("callback_url=http%3A%2F%2F127.0.0.1%3A4321%2Fcallback"));
        assert!(url.contains("code_challenge=chal_1-2"));
        assert!(url.contains("code_challenge_method=S256"));
    }

    /// Spawns a loopback HTTP server that returns `scripted` responses in order
    /// for each incoming request. Used to emulate OAuth upstreams offline with
    /// no external network calls.
    fn spawn_loopback_http_server(scripted: Vec<String>) -> (u16, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            for body in scripted {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let mut raw = Vec::new();
                loop {
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (port, handle)
    }

    #[test]
    fn openrouter_pkce_flow_exchanges_code_over_loopback() {
        let key_body = r#"{"key":"sk-or-v1-test1234567890abcdef"}"#;
        let (port, _server) = spawn_loopback_http_server(vec![key_body.to_string()]);
        let base = format!("http://127.0.0.1:{port}");
        let key = exchange_openrouter_code("auth-code-123", "verifier-abc", &base).unwrap();
        assert_eq!(key, "sk-or-v1-test1234567890abcdef");
        drop(_server);
    }

    #[test]
    fn github_device_flow_succeeds_over_loopback() {
        let start_body =
            r#"{"device_code":"dev-1","user_code":"USER-1","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#;
        let token_body = r#"{"access_token":"gho_test1234567890abcdef","token_type":"bearer","scope":"read:user"}"#;
        let (port, _server) = spawn_loopback_http_server(vec![
            start_body.to_string(),
            token_body.to_string(),
        ]);
        let base = format!("http://127.0.0.1:{port}");
        let start = oauth_github_device_start_blocking(Some("test-client-id".to_string()), &base).unwrap();
        let device_code = start["deviceCode"].as_str().unwrap().to_string();
        assert!(!device_code.is_empty());
        let res =
            oauth_github_device_poll_inner(Some("test-client-id".to_string()), device_code, &base, false)
                .unwrap();
        assert_eq!(res["state"].as_str(), Some("completed"));
        assert_eq!(res["secretName"].as_str(), Some("GITHUB_TOKEN"));
        drop(_server);
    }

    #[test]
    fn github_device_flow_pending_and_slow_down() {
        let start_body =
            r#"{"device_code":"dev-2","user_code":"USER-2","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#;
        let (port, _server) = spawn_loopback_http_server(vec![
            start_body.to_string(),
            r#"{"error":"authorization_pending"}"#.to_string(),
            r#"{"error":"slow_down"}"#.to_string(),
        ]);
        let base = format!("http://127.0.0.1:{port}");
        oauth_github_device_start_blocking(Some("test-client-id".to_string()), &base).unwrap();
        let res = oauth_github_device_poll_blocking(Some("test-client-id".to_string()), "dev-2".to_string(), &base)
            .unwrap();
        assert_eq!(res["state"].as_str(), Some("pending"));
        let res2 = oauth_github_device_poll_blocking(Some("test-client-id".to_string()), "dev-2".to_string(), &base)
            .unwrap();
        assert_eq!(res2["state"].as_str(), Some("pending"));
        drop(_server);
    }

    #[test]
    fn github_device_flow_denied_and_expired() {
        let start_body =
            r#"{"device_code":"dev-3","user_code":"USER-3","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#;
        let (port, _server) = spawn_loopback_http_server(vec![
            start_body.to_string(),
            r#"{"error":"access_denied"}"#.to_string(),
            r#"{"error":"expired_token"}"#.to_string(),
        ]);
        let base = format!("http://127.0.0.1:{port}");
        oauth_github_device_start_blocking(Some("test-client-id".to_string()), &base).unwrap();
        let res = oauth_github_device_poll_blocking(Some("test-client-id".to_string()), "dev-3".to_string(), &base)
            .unwrap();
        assert_eq!(res["state"].as_str(), Some("failed"));
        assert_eq!(res["error"].as_str(), Some("access_denied"));
        let res2 = oauth_github_device_poll_blocking(Some("test-client-id".to_string()), "dev-3".to_string(), &base)
            .unwrap();
        assert_eq!(res2["state"].as_str(), Some("failed"));
        assert_eq!(res2["error"].as_str(), Some("expired_token"));
        drop(_server);
    }
}
