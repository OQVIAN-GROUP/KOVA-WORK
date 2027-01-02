//! Context window compaction & stale tool-output pruning across
//! OpenAI-compatible, Anthropic, and Gemini message formats.

use super::{cap_head_tail_utf8, cap_utf8};
use crate::agent_exec::ApiProtocol;
use serde_json::{json, Value};

pub(crate) fn messages_byte_size(messages: &[Value]) -> usize {
    messages.iter().map(|m| m.to_string().len()).sum()
}

pub(crate) fn prune_stale_tool_outputs(
    protocol: ApiProtocol,
    messages: &mut [Value],
    keep_tail: usize,
    stale_threshold_bytes: usize,
) -> usize {
    if messages.len() <= keep_tail {
        return 0;
    }
    let end = messages.len() - keep_tail;
    let mut pruned = 0usize;
    let trim_str = |s: &str| -> Option<String> {
        if s.len() <= stale_threshold_bytes || s.starts_with("[earlier tool output trimmed") {
            return None;
        }
        let preview = cap_head_tail_utf8(s, 1024);
        Some(format!(
            "[earlier tool output trimmed from {} bytes to save tokens — re-read if needed]\n{preview}",
            s.len()
        ))
    };
    for msg in messages.iter_mut().take(end) {
        match protocol {
            ApiProtocol::Gemini => {
                if msg.get("role").and_then(Value::as_str) != Some("user") {
                    continue;
                }
                if let Some(parts) = msg.get_mut("parts").and_then(Value::as_array_mut) {
                    for part in parts {
                        if part.get("inlineData").is_some() {
                            *part = json!({ "text": "[pruned earlier image]" });
                            pruned += 1;
                            continue;
                        }
                        if let Some(out) = part
                            .get_mut("functionResponse")
                            .and_then(|fr| fr.get_mut("response"))
                            .and_then(Value::as_object_mut)
                            .and_then(|r| r.get_mut("output"))
                        {
                            if let Some(trimmed) = out.as_str().and_then(trim_str) {
                                *out = Value::String(trimmed);
                                pruned += 1;
                            }
                        }
                    }
                }
            }
            ApiProtocol::Anthropic => {
                if msg.get("role").and_then(Value::as_str) != Some("user") {
                    continue;
                }
                if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("image") {
                            *b = json!({ "type": "text", "text": "[pruned earlier image]" });
                            pruned += 1;
                            continue;
                        }
                        if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                            if let Some(c) = b.get_mut("content") {
                                if let Some(trimmed) = c.as_str().and_then(trim_str) {
                                    *c = Value::String(trimmed);
                                    pruned += 1;
                                } else if let Some(inner) = c.as_array_mut() {
                                    for ib in inner {
                                        if ib.get("type").and_then(Value::as_str) == Some("image") {
                                            *ib = json!({ "type": "text", "text": "[pruned earlier image]" });
                                            pruned += 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {
                if msg.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(obj) = msg.as_object_mut() {
                        if obj.remove("reasoning_content").is_some() {
                            pruned += 1;
                        }
                        if obj.remove("_responses_reasoning").is_some() {
                            pruned += 1;
                        }
                    }
                    continue;
                }
                if msg.get("role").and_then(Value::as_str) == Some("user") {
                    if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                        for b in blocks {
                            if b.get("type").and_then(Value::as_str) == Some("image_url") {
                                *b = json!({ "type": "text", "text": "[pruned earlier image]" });
                                pruned += 1;
                            }
                        }
                    }
                    continue;
                }
                if msg.get("role").and_then(Value::as_str) != Some("tool") {
                    continue;
                }
                if let Some(c) = msg.get_mut("content") {
                    if let Some(trimmed) = c.as_str().and_then(trim_str) {
                        *c = Value::String(trimmed);
                        pruned += 1;
                    }
                }
            }
        }
    }
    pruned
}

pub(crate) fn build_semantic_compaction_transcript(
    protocol: ApiProtocol,
    older_messages: &[Value],
    max_chars: usize,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for msg in older_messages {
        if used >= max_chars {
            break;
        }
        let line = match protocol {
            ApiProtocol::Gemini => {
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
                let mut parts_txt = Vec::new();
                if let Some(parts) = msg.get("parts").and_then(Value::as_array) {
                    for p in parts {
                        if let Some(t) = p.get("text").and_then(Value::as_str) {
                            parts_txt.push(cap_utf8(t.trim(), 500));
                        } else if let Some(fc) = p.get("functionCall") {
                            let name = fc.get("name").and_then(Value::as_str).unwrap_or("tool");
                            parts_txt.push(format!("[call {name}]"));
                        } else if let Some(fr) = p.get("functionResponse") {
                            let name = fr.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let out = fr
                                .get("response")
                                .and_then(|r| r.get("output"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            parts_txt.push(format!("[result {name}: {}]", cap_utf8(out, 240)));
                        }
                    }
                }
                format!("{role}: {}", parts_txt.join(" "))
            }
            ApiProtocol::Anthropic => {
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
                let mut parts_txt = Vec::new();
                match msg.get("content") {
                    Some(Value::String(s)) => parts_txt.push(cap_utf8(s.trim(), 500)),
                    Some(Value::Array(arr)) => {
                        for b in arr {
                            match b.get("type").and_then(Value::as_str) {
                                Some("text") => {
                                    if let Some(t) = b.get("text").and_then(Value::as_str) {
                                        parts_txt.push(cap_utf8(t.trim(), 500));
                                    }
                                }
                                Some("tool_use") => {
                                    let name = b.get("name").and_then(Value::as_str).unwrap_or("tool");
                                    parts_txt.push(format!("[call {name}]"));
                                }
                                Some("tool_result") => {
                                    let out = b.get("content").and_then(Value::as_str).unwrap_or("");
                                    parts_txt.push(format!("[result: {}]", cap_utf8(out, 240)));
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
                format!("{role}: {}", parts_txt.join(" "))
            }
            ApiProtocol::OpenAiCompat => {
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
                if role == "tool" {
                    let out = msg.get("content").and_then(Value::as_str).unwrap_or("");
                    format!("tool: [result: {}]", cap_utf8(out, 240))
                } else {
                    let mut parts_txt = Vec::new();
                    if let Some(s) = msg.get("content").and_then(Value::as_str) {
                        if !s.trim().is_empty() {
                            parts_txt.push(cap_utf8(s.trim(), 500));
                        }
                    }
                    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            let name = tc
                                .get("function")
                                .and_then(|f| f.get("name"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool");
                            parts_txt.push(format!("[call {name}]"));
                        }
                    }
                    format!("{role}: {}", parts_txt.join(" "))
                }
            }
        };
        let cleaned = line.trim().to_string();
        if cleaned.is_empty() {
            continue;
        }
        used = used.saturating_add(cleaned.len() + 1);
        lines.push(cleaned);
    }
    cap_utf8(&lines.join("\n"), max_chars)
}

pub(crate) fn apply_semantic_compaction_summary(
    protocol: ApiProtocol,
    messages: &mut Vec<Value>,
    summary: &str,
    keep_tail: usize,
) -> bool {
    let trimmed = summary.trim();
    if trimmed.is_empty() || messages.len() <= keep_tail.max(1) + 1 {
        return false;
    }
    let mut split = messages.len().saturating_sub(keep_tail.max(1));
    let is_tool_result_msg = |m: &Value| match protocol {
        ApiProtocol::OpenAiCompat => m.get("role").and_then(Value::as_str) == Some("tool"),
        ApiProtocol::Gemini => m
            .get("parts")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|p| p.get("functionResponse").is_some())),
        ApiProtocol::Anthropic => m
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
            }),
    };
    while split > 0 && is_tool_result_msg(&messages[split]) {
        split -= 1;
    }
    if split < 2 {
        return false;
    }
    let text = format!(
        "[Compacted conversation summary — preserve all facts, file paths, and decisions below]:\n\n{}",
        cap_utf8(trimmed, 16_000)
    );
    let summary_msg = match protocol {
        ApiProtocol::Gemini => json!({ "role": "user", "parts": [{ "text": text }] }),
        _ => json!({ "role": "user", "content": text }),
    };
    messages.splice(0..split, std::iter::once(summary_msg));
    true
}

pub(crate) fn compact_messages_to_budget(protocol: ApiProtocol, messages: &mut [Value], max_bytes: usize) {
    let marker = "[compacted earlier tool output]";
    let keep_tail = 2usize;
    if messages.len() <= keep_tail {
        return;
    }
    let mut total_bytes = messages_byte_size(messages);
    if total_bytes <= max_bytes {
        return;
    }
    let end = messages.len().saturating_sub(keep_tail);
    for msg in messages.iter_mut().take(end) {
        if total_bytes <= max_bytes {
            break;
        }
        let before = msg.to_string().len();
        let mut changed = false;
        match protocol {
            ApiProtocol::Gemini => {
                if msg.get("role").and_then(Value::as_str) != Some("user") {
                    continue;
                }
                if let Some(parts) = msg.get_mut("parts").and_then(Value::as_array_mut) {
                    for part in parts {
                        if let Some(resp) = part
                            .get_mut("functionResponse")
                            .and_then(|fr| fr.get_mut("response"))
                            .and_then(Value::as_object_mut)
                        {
                            if let Some(out) = resp.get_mut("output") {
                                if out.as_str().is_some_and(|s| s.len() > marker.len()) {
                                    *out = Value::String(marker.to_string());
                                    changed = true;
                                }
                            }
                        }
                    }
                }
            }
            ApiProtocol::Anthropic => {
                if msg.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                        let old_len = blocks.len();
                        blocks.retain(|b| {
                            !matches!(
                                b.get("type").and_then(Value::as_str),
                                Some("thinking") | Some("redacted_thinking")
                            )
                        });
                        if blocks.len() != old_len {
                            changed = true;
                        }
                    }
                } else if msg.get("role").and_then(Value::as_str) == Some("user") {
                    if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                        for b in blocks {
                            if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                                if let Some(c) = b.get_mut("content") {
                                    if c.as_str().is_some_and(|s| s.len() > marker.len()) {
                                        *c = Value::String(marker.to_string());
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {
                if msg.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(obj) = msg.as_object_mut() {
                        if obj.remove("reasoning_content").is_some() {
                            changed = true;
                        }
                        if obj.remove("_responses_reasoning").is_some() {
                            changed = true;
                        }
                    }
                } else if msg.get("role").and_then(Value::as_str) == Some("tool") {
                    if let Some(c) = msg.get_mut("content") {
                        if c.as_str().is_some_and(|s| s.len() > marker.len()) {
                            *c = Value::String(marker.to_string());
                            changed = true;
                        }
                    }
                }
            }
        }
        if changed {
            let after = msg.to_string().len();
            total_bytes = total_bytes.saturating_sub(before).saturating_add(after);
        }
    }
    if total_bytes <= max_bytes || end <= 1 {
        return;
    }
    // Stage 2: shrink long older chat text (never messages[0] or the tail).
    let shrink = |s: &str| -> Option<String> {
        if s.len() > 240 {
            Some(format!("{}\n…[compacted earlier message]", cap_utf8(s, 160)))
        } else {
            None
        }
    };
    for msg in messages.iter_mut().take(end).skip(1) {
        if total_bytes <= max_bytes {
            break;
        }
        let before = msg.to_string().len();
        let mut changed = false;
        match protocol {
            ApiProtocol::Gemini => {
                if let Some(parts) = msg.get_mut("parts").and_then(Value::as_array_mut) {
                    for part in parts {
                        if let Some(n) = part.get("text").and_then(Value::as_str).and_then(shrink) {
                            part["text"] = Value::String(n);
                            changed = true;
                        }
                    }
                }
            }
            _ => {
                if msg.get("role").and_then(Value::as_str) == Some("tool") {
                    continue;
                }
                match msg.get("content").cloned() {
                    Some(Value::String(s)) => {
                        if let Some(n) = shrink(&s) {
                            msg["content"] = Value::String(n);
                            changed = true;
                        }
                    }
                    Some(Value::Array(_)) if protocol == ApiProtocol::Anthropic => {
                        if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                            for b in blocks {
                                if b.get("type").and_then(Value::as_str) != Some("text") {
                                    continue;
                                }
                                if let Some(n) = b.get("text").and_then(Value::as_str).and_then(shrink) {
                                    b["text"] = Value::String(n);
                                    changed = true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        if changed {
            let after = msg.to_string().len();
            total_bytes = total_bytes.saturating_sub(before).saturating_add(after);
        }
    }
}
