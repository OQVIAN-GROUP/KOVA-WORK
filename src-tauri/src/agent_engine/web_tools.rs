//! Web fetch SSRF validation, HTML readability extraction, search-loop
//! braking, and headless Chromium executable discovery helpers.

use super::{cap_utf8, ToolOutcome, DNS_RESOLVE_TIMEOUT, MAX_TOOL_OUTPUT_BYTES, TEMP_PROFILE_SEQ};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn is_disallowed_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || o[0] == 0 // 0.0.0.0/8
                || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT 100.64.0.0/10
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // 198.18.0.0/15
                || o[0] >= 240 // 240.0.0.0/4 reserved
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_disallowed_ip(std::net::IpAddr::V4(mapped));
            }
            let s = v6.segments();
            // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
            if s[0..6] == [0, 0, 0, 0, 0, 0] && !(s[6] == 0 && s[7] <= 1) {
                let v4 = std::net::Ipv4Addr::new(
                    (s[6] >> 8) as u8,
                    s[6] as u8,
                    (s[7] >> 8) as u8,
                    s[7] as u8,
                );
                return is_disallowed_ip(std::net::IpAddr::V4(v4));
            }
            // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
            if s[0] == 0x0064 && s[1] == 0xff9b {
                if s[2] == 0x0001 {
                    return true;
                }
                if s[2..6] == [0, 0, 0, 0] {
                    let v4 = std::net::Ipv4Addr::new(
                        (s[6] >> 8) as u8,
                        s[6] as u8,
                        (s[7] >> 8) as u8,
                        s[7] as u8,
                    );
                    return is_disallowed_ip(std::net::IpAddr::V4(v4));
                }
            }
            // 6to4 2002::/16
            if s[0] == 0x2002 {
                let v4 = std::net::Ipv4Addr::new(
                    (s[1] >> 8) as u8,
                    s[1] as u8,
                    (s[2] >> 8) as u8,
                    s[2] as u8,
                );
                return is_disallowed_ip(std::net::IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Validates a public http/https URL lexically and blocks SSRF into loopback/private/link-local hosts
/// and non-standard ports (only 80/443 permitted).
pub(crate) fn validate_public_web_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("URL must be between 1 and 2048 characters".into());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("URL must not contain whitespace or control characters".into());
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "Enter a valid http:// or https:// URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http:// and https:// URLs are allowed".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Embedded credentials in URLs are not allowed".into());
    }
    let port = parsed.port_or_known_default().unwrap_or(0);
    if !matches!(port, 80 | 443) {
        return Err("Only ports 80 and 443 are allowed for web_fetch".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL must include a host".to_string())?;
    let host_l = host
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if host_l.is_empty() {
        return Err("URL must include a host".into());
    }
    if host_l == "localhost"
        || host_l.ends_with(".localhost")
        || host_l.ends_with(".local")
        || host_l.ends_with(".internal")
    {
        return Err("Private or local hosts are blocked for web_fetch".into());
    }
    if let Ok(ip) = host_l.parse::<std::net::IpAddr>() {
        if is_disallowed_ip(ip) {
            return Err("Private, loopback, or link-local IP addresses are blocked".into());
        }
    }
    Ok(parsed.to_string())
}

pub(crate) fn resolve_public_web_target_with<F>(
    raw: &str,
    resolver: F,
) -> Result<(String, String, u16, std::net::IpAddr), String>
where
    F: FnOnce(&str, u16) -> Result<Vec<std::net::IpAddr>, String>,
{
    let url = validate_public_web_url(raw)?;
    let parsed = tauri::Url::parse(&url).map_err(|_| "Invalid URL".to_string())?;
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| "URL must include a host".to_string())?;
    let host = host_raw.trim_matches(|c| c == '[' || c == ']').to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    if !matches!(port, 80 | 443) {
        return Err("Only ports 80 and 443 are allowed for web_fetch".into());
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_disallowed_ip(ip) {
            return Err("Private, loopback, or link-local IP addresses are blocked".into());
        }
        return Ok((url, host, port, ip));
    }
    let addrs = resolver(&host, port)?;
    if addrs.is_empty() {
        return Err("DNS lookup returned no addresses (failing closed)".into());
    }
    for ip in &addrs {
        if is_disallowed_ip(*ip) {
            return Err("Host resolves to a private, loopback, or reserved IP address".into());
        }
    }
    let pinned = addrs
        .iter()
        .copied()
        .find(std::net::IpAddr::is_ipv4)
        .unwrap_or(addrs[0]);
    Ok((url, host, port, pinned))
}

pub(crate) fn resolve_public_web_target(raw: &str) -> Result<(String, String, u16, std::net::IpAddr), String> {
    resolve_public_web_target_with(raw, |host, port| {
        let host_owned = host.to_string();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let res = std::net::ToSocketAddrs::to_socket_addrs(&(host_owned.as_str(), port))
                .map(|iter| iter.map(|sa| sa.ip()).collect::<Vec<_>>())
                .map_err(|e| format!("DNS resolution failed (failing closed): {e}"));
            let _ = tx.send(res);
        });
        rx.recv_timeout(DNS_RESOLVE_TIMEOUT)
            .map_err(|_| "DNS resolution timed out (failing closed)".to_string())?
    })
}

pub(crate) fn strip_html_block(html: &str, tag: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(html.len());
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find(&open) {
        let start = pos + rel;
        out.push_str(&html[pos..start]);
        if let Some(end_rel) = lower[start..].find(&close) {
            pos = start + end_rel + close.len();
        } else {
            pos = html.len();
            break;
        }
    }
    if pos < html.len() {
        out.push_str(&html[pos..]);
    }
    out
}

pub(crate) fn decode_basic_entities(s: &str) -> String {
    let named = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&rsquo;", "’")
        .replace("&lsquo;", "‘")
        .replace("&rdquo;", "”")
        .replace("&ldquo;", "“")
        .replace("&hellip;", "…");
    if !named.contains("&#") {
        return named;
    }
    let mut out = String::with_capacity(named.len());
    let mut rest = named.as_str();
    while let Some(idx) = rest.find("&#") {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + 2..];
        if let Some(semi) = after.find(';') {
            let token = &after[..semi];
            if token.len() <= 8 {
                let code = if let Some(hex) = token
                    .strip_prefix('x')
                    .or_else(|| token.strip_prefix('X'))
                {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    token.parse::<u32>().ok()
                };
                if let Some(ch) = code.and_then(char::from_u32) {
                    out.push(ch);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push_str("&#");
        rest = after;
    }
    out.push_str(rest);
    out
}

pub(crate) fn strip_html_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

pub(crate) fn html_to_readable_text(raw: &str) -> String {
    let no_comments = strip_html_comments(raw);
    let no_script = strip_html_block(&no_comments, "script");
    let no_style = strip_html_block(&no_script, "style");
    let no_svg = strip_html_block(&no_style, "svg");
    let no_nav = strip_html_block(&no_svg, "nav");
    let no_footer = strip_html_block(&no_nav, "footer");
    let no_noscript = strip_html_block(&no_footer, "noscript");
    let mut out = String::with_capacity(no_noscript.len());
    let mut tag_buf = String::new();
    let mut in_tag = false;
    for ch in no_noscript.chars() {
        match ch {
            '<' => {
                in_tag = true;
                tag_buf.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                let t = tag_buf.trim().to_ascii_lowercase();
                if t.starts_with("h1")
                    || t.starts_with("h2")
                    || t.starts_with("h3")
                    || t.starts_with("h4")
                {
                    out.push_str("\n# ");
                } else if t.starts_with("/h1")
                    || t.starts_with("/h2")
                    || t.starts_with("/h3")
                    || t.starts_with("/h4")
                    || t.starts_with("/p")
                    || t.starts_with("/div")
                    || t.starts_with("/li")
                    || t.starts_with("br")
                {
                    out.push('\n');
                } else if t.starts_with("li") {
                    out.push_str("\n- ");
                } else if t.starts_with("pre") || t.starts_with("/pre") {
                    out.push_str("\n```\n");
                } else {
                    out.push(' ');
                }
            }
            _ if in_tag => {
                if tag_buf.len() < 128 {
                    tag_buf.push(ch);
                }
            }
            _ => out.push(ch),
        }
    }
    let decoded = decode_basic_entities(&out);
    let mut lines: Vec<String> = Vec::new();
    for line in decoded.lines() {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    lines.join("\n")
}

pub(crate) fn extract_http_status_from_curl_stderr(stderr: &str) -> Option<u16> {
    if let Some(after) = stderr.rsplit(':').next() {
        let digits: String = after
            .trim()
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        if digits.len() == 3 {
            if let Ok(code) = digits.parse::<u16>() {
                if (100..=599).contains(&code) {
                    return Some(code);
                }
            }
        }
    }
    stderr
        .split(|c: char| !c.is_ascii_digit())
        .find(|tok| tok.len() == 3)
        .and_then(|tok| tok.parse::<u16>().ok())
        .filter(|c| (100..=599).contains(c))
}

pub(crate) fn friendly_web_error(code: i32, stderr: &str) -> String {
    if code == 28 {
        return "Web request timed out.".into();
    }
    let trimmed = stderr.trim();
    if code == 22 {
        if let Some(status) = extract_http_status_from_curl_stderr(trimmed) {
            return match status {
                202 => "Website returned HTTP 202 (soft-block or async challenge), not a readable page.".into(),
                300..=399 => format!("Redirects are blocked for web_fetch (HTTP {status})."),
                401 | 403 => format!("Access denied by website (HTTP {status})."),
                404 => "Page not found at that URL (HTTP 404).".into(),
                429 => "Website rate-limited the request (HTTP 429).".into(),
                500..=599 => format!("Website returned a server error (HTTP {status})."),
                _ => format!("Website returned HTTP {status}."),
            };
        }
    }
    if trimmed.is_empty() {
        format!("Web request failed (exit {code})")
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn is_allowed_web_content_type(content_type: &str) -> bool {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() {
        return false;
    }
    mime.starts_with("text/")
        || mime == "application/json"
        || mime.ends_with("+json")
        || mime == "application/xml"
        || mime.ends_with("+xml")
        || mime == "application/xhtml+xml"
}

pub(crate) fn extract_web_fetch_redirect(raw_with_meta: &str) -> Option<(u16, String)> {
    const META_MARKER: &str = "\n__KOVA_META__:";
    let idx = raw_with_meta.rfind(META_MARKER)?;
    let meta = raw_with_meta[idx + META_MARKER.len()..].trim();
    let mut parts = meta.splitn(3, '|');
    let status = parts.next()?.trim().parse::<u16>().ok()?;
    let _content_type = parts.next();
    let redirect_url = parts.next()?.trim();
    if matches!(status, 301 | 302 | 303 | 307 | 308) && !redirect_url.is_empty() {
        Some((status, redirect_url.to_string()))
    } else {
        None
    }
}

pub(crate) fn parse_and_validate_web_fetch_response(raw_with_meta: &str) -> Result<String, String> {
    const META_MARKER: &str = "\n__KOVA_META__:";
    let Some(idx) = raw_with_meta.rfind(META_MARKER) else {
        return Err("Malformed web fetch response metadata".into());
    };
    let body = &raw_with_meta[..idx];
    let meta = raw_with_meta[idx + META_MARKER.len()..].trim();
    let mut parts = meta.splitn(3, '|');
    let code_str = parts.next().unwrap_or("").trim();
    let content_type = parts.next().unwrap_or("").trim();
    let status = code_str.parse::<u16>().unwrap_or(0);
    if status != 200 {
        return Err(match status {
            202 => "Website returned HTTP 202 (soft-block or async challenge), not a readable page.".into(),
            300..=399 => format!("Redirects are blocked for web_fetch (HTTP {status}). Pass the final public URL directly."),
            401 | 403 => format!("Access denied by website (HTTP {status})."),
            404 => "Page not found at that URL (HTTP 404).".into(),
            429 => "Website rate-limited the request (HTTP 429).".into(),
            500..=599 => format!("Website returned a server error (HTTP {status})."),
            _ => format!("Website returned HTTP {status} (expected 200)."),
        });
    }
    if !is_allowed_web_content_type(content_type) {
        return Err(format!(
            "Unsupported or missing Content-Type '{content_type}' for web_fetch"
        ));
    }
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let readable = if mime == "application/json" || mime.ends_with("+json") || mime == "text/plain"
    {
        body.to_string()
    } else {
        html_to_readable_text(body)
    };
    if readable.trim().is_empty() {
        return Err("Website returned an empty or unreadable body.".into());
    }
    Ok(cap_utf8(&readable, MAX_TOOL_OUTPUT_BYTES))
}

pub(crate) fn is_web_search_soft_block(outcome: &ToolOutcome) -> bool {
    !outcome.ok || outcome.output.contains("No web results found")
}

pub(crate) fn note_search_loop_brake(
    tool_name: &str,
    outcome: &mut ToolOutcome,
    consecutive_fails: &mut usize,
) {
    if tool_name != "web_search" {
        return;
    }
    if is_web_search_soft_block(outcome) {
        *consecutive_fails += 1;
        let all_backends_failed = outcome
            .output
            .contains("Live web search returned no usable results");
        if *consecutive_fails >= 2 || all_backends_failed {
            outcome.output.push_str(
                "\n[STOP: web_search returned no usable results. Stop calling web_search now and tell the user clearly that live web search was blocked/empty unless Brave Search, Exa, or Tavily is connected in Connectors.]",
            );
        }
    } else {
        *consecutive_fails = 0;
    }
}

pub(crate) struct TempBrowserProfile(pub(crate) PathBuf);

impl TempBrowserProfile {
    pub(crate) fn create() -> Result<Self, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = TEMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "kova-chromium-{}-{seq}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Could not create ephemeral Chromium profile: {e}"))?;
        Ok(Self(dir))
    }
}

impl Drop for TempBrowserProfile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn render_js_browser_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(target_os = "windows")]
    {
        let suffixes = [
            r"Google\Chrome\Application\chrome.exe",
            r"Microsoft\Edge\Application\msedge.exe",
            r"Chromium\Application\chrome.exe",
        ];
        for var in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(var) {
                for suffix in suffixes {
                    out.push(PathBuf::from(&base).join(suffix));
                }
            }
        }
        out.push(PathBuf::from("chrome.exe"));
        out.push(PathBuf::from("msedge.exe"));
        out.push(PathBuf::from("chromium.exe"));
    }
    #[cfg(target_os = "macos")]
    {
        for path in [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ] {
            out.push(PathBuf::from(path));
        }
        out.push(PathBuf::from("google-chrome"));
        out.push(PathBuf::from("chromium"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for path in [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
            "/usr/bin/microsoft-edge-stable",
            "/snap/bin/chromium",
        ] {
            out.push(PathBuf::from(path));
        }
        for name in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
        ] {
            out.push(PathBuf::from(name));
        }
    }
    out
}

pub(crate) fn resolve_first_existing_browser(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| p.is_file()).cloned()
}

pub(crate) fn find_command_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
}

pub(crate) fn resolve_render_js_browser() -> Result<PathBuf, String> {
    let candidates = render_js_browser_candidates();
    if let Some(found) = resolve_first_existing_browser(&candidates) {
        return Ok(found);
    }
    for name in [
        "google-chrome",
        "chromium",
        "chromium-browser",
        "chrome.exe",
        "msedge.exe",
    ] {
        if let Some(found) = find_command_on_path(name) {
            return Ok(found);
        }
    }
    Err("No Chrome, Edge, or Chromium executable found for renderJs. Install Chrome/Edge or disable renderJs.".into())
}

