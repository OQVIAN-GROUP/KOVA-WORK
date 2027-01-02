//! Uniform `EngineTool` trait & dynamic `ToolRegistry`.
//!
//! Unifies built-in tools, dynamically mounted MCP tools, and custom test/plugin
//! tools behind a single schema, permission classification, and dispatch contract.

use super::{
    is_edit_tool, is_read_only_tool, is_untrusted_external_tool, requires_approval_with_context,
    tool_definitions_openai, MountedMcpTool, PermissionMode, ToolOutcome,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

/// Execution context passed to registered `EngineTool` implementations.
#[allow(dead_code)]
pub struct ToolExecContext<'a> {
    pub repo_root: &'a Path,
    pub workspace_id: &'a str,
    pub session_id: &'a str,
    pub permission_mode: PermissionMode,
}

/// Unified interface implemented by built-in, MCP, and custom engine tools.
pub trait EngineTool: Send + Sync {
    fn name(&self) -> &str;
    fn description(&self) -> &str;
    fn parameters_schema(&self) -> Value;
    fn is_read_only(&self) -> bool {
        false
    }
    fn is_edit(&self) -> bool {
        false
    }
    fn is_untrusted_external(&self) -> bool {
        false
    }
    fn execute(&self, ctx: &ToolExecContext<'_>, args: &Value) -> ToolOutcome;
}

/// Descriptor-only adapter for built-in tools exported via `tool_definitions_openai()`.
struct BuiltinDescriptorTool {
    name: String,
    description: String,
    parameters: Value,
}

impl EngineTool for BuiltinDescriptorTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn description(&self) -> &str {
        &self.description
    }
    fn parameters_schema(&self) -> Value {
        self.parameters.clone()
    }
    fn is_read_only(&self) -> bool {
        is_read_only_tool(&self.name)
    }
    fn is_edit(&self) -> bool {
        is_edit_tool(&self.name)
    }
    fn is_untrusted_external(&self) -> bool {
        is_untrusted_external_tool(&self.name)
    }
    fn execute(&self, _ctx: &ToolExecContext<'_>, _args: &Value) -> ToolOutcome {
        ToolOutcome {
            call_id: String::new(),
            name: self.name.clone(),
            ok: false,
            output: format!("Tool '{}' is dispatched by the core runtime loop", self.name),
            summary: format!("descriptor-only: {}", self.name),
            running: false,
            change: None,
            todos: None,
            images: None,
            duration_ms: Some(0),
        }
    }
}

/// Adapter exposing a dynamically mounted MCP tool through the uniform `EngineTool` trait.
pub struct DynamicMcpTool {
    pub tool: MountedMcpTool,
}

impl EngineTool for DynamicMcpTool {
    fn name(&self) -> &str {
        &self.tool.fn_name
    }
    fn description(&self) -> &str {
        &self.tool.description
    }
    fn parameters_schema(&self) -> Value {
        self.tool
            .input_schema
            .clone()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }))
    }
    fn is_read_only(&self) -> bool {
        false
    }
    fn is_edit(&self) -> bool {
        false
    }
    fn is_untrusted_external(&self) -> bool {
        true
    }
    fn execute(&self, _ctx: &ToolExecContext<'_>, _args: &Value) -> ToolOutcome {
        ToolOutcome {
            call_id: String::new(),
            name: self.tool.fn_name.clone(),
            ok: false,
            output: format!(
                "MCP tool '{}' is invoked through the MCP session pool",
                self.tool.fn_name
            ),
            summary: format!("mcp-adapter: {}", self.tool.fn_name),
            running: false,
            change: None,
            todos: None,
            images: None,
            duration_ms: Some(0),
        }
    }
}

/// Thread-safe registry maintaining deterministic tool ordering, schema export,
/// permission evaluation, and uniform dispatch.
#[derive(Default)]
pub struct ToolRegistry {
    tools: HashMap<String, Arc<dyn EngineTool>>,
    order: Vec<String>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, tool: Arc<dyn EngineTool>) {
        let name = tool.name().to_string();
        if !self.tools.contains_key(&name) {
            self.order.push(name.clone());
        }
        self.tools.insert(name, tool);
    }

    #[allow(dead_code)]
    pub fn unregister(&mut self, name: &str) -> bool {
        if self.tools.remove(name).is_some() {
            self.order.retain(|n| n != name);
            true
        } else {
            false
        }
    }

    pub fn get(&self, name: &str) -> Option<&Arc<dyn EngineTool>> {
        self.tools.get(name)
    }

    pub fn list_names(&self) -> Vec<String> {
        self.order.clone()
    }

    pub fn definitions_openai(&self) -> Value {
        let arr: Vec<Value> = self
            .order
            .iter()
            .filter_map(|name| self.tools.get(name))
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name(),
                        "description": t.description(),
                        "parameters": t.parameters_schema(),
                    }
                })
            })
            .collect();
        Value::Array(arr)
    }

    pub fn dispatch(
        &self,
        name: &str,
        ctx: &ToolExecContext<'_>,
        args: &Value,
    ) -> Result<ToolOutcome, String> {
        let tool = self
            .tools
            .get(name)
            .ok_or_else(|| format!("Unknown tool: {name}"))?;
        Ok(tool.execute(ctx, args))
    }

    pub fn requires_approval(
        &self,
        mode: PermissionMode,
        name: &str,
        untrusted_seen: bool,
    ) -> bool {
        if let Some(tool) = self.tools.get(name) {
            if tool.is_untrusted_external() {
                return mode != PermissionMode::Bypass;
            }
            if mode == PermissionMode::Plan {
                return !tool.is_read_only();
            }
            if mode == PermissionMode::AcceptEdits && !untrusted_seen && (tool.is_read_only() || tool.is_edit()) {
                return false;
            }
        }
        requires_approval_with_context(mode, name, untrusted_seen)
    }
}

/// Builds the default registry populated with built-in tool descriptors and
/// any dynamically mounted MCP tools.
pub fn build_default_registry(dynamic_mcp: &[MountedMcpTool]) -> ToolRegistry {
    let mut reg = ToolRegistry::new();
    if let Some(defs) = tool_definitions_openai().as_array() {
        for def in defs {
            let func = def.get("function").unwrap_or(def);
            let Some(name) = func.get("name").and_then(Value::as_str) else {
                continue;
            };
            let description = func
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let parameters = func
                .get("parameters")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            reg.register(Arc::new(BuiltinDescriptorTool {
                name: name.to_string(),
                description,
                parameters,
            }));
        }
    }
    for mcp in dynamic_mcp {
        reg.register(Arc::new(DynamicMcpTool { tool: mcp.clone() }));
    }
    reg
}

#[cfg(test)]
mod tests {
    use super::*;

    struct EchoTool;
    impl EngineTool for EchoTool {
        fn name(&self) -> &str {
            "custom_echo"
        }
        fn description(&self) -> &str {
            "Echoes input text"
        }
        fn parameters_schema(&self) -> Value {
            json!({
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            })
        }
        fn is_read_only(&self) -> bool {
            true
        }
        fn execute(&self, _ctx: &ToolExecContext<'_>, args: &Value) -> ToolOutcome {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("");
            ToolOutcome {
                call_id: "c1".into(),
                name: self.name().into(),
                ok: true,
                output: text.to_string(),
                summary: format!("echo {text}"),
                running: false,
                change: None,
                todos: None,
                images: None,
                duration_ms: Some(0),
            }
        }
    }

    #[test]
    fn registry_registers_dispatches_and_exports_openai_schema() {
        let mut reg = ToolRegistry::new();
        reg.register(Arc::new(EchoTool));
        assert_eq!(reg.list_names(), vec!["custom_echo"]);
        let ctx = ToolExecContext {
            repo_root: Path::new("."),
            workspace_id: "ws",
            session_id: "s1",
            permission_mode: PermissionMode::Plan,
        };
        let out = reg
            .dispatch("custom_echo", &ctx, &json!({ "text": "hi" }))
            .unwrap();
        assert!(out.ok);
        assert_eq!(out.output, "hi");
        assert!(!reg.requires_approval(PermissionMode::Plan, "custom_echo", false));
        let defs = reg.definitions_openai();
        assert_eq!(defs[0]["function"]["name"], "custom_echo");
    }

    #[test]
    fn default_registry_includes_builtins_and_marks_mcp_untrusted() {
        let mcp = MountedMcpTool {
            fn_name: "mcp_srv_query".into(),
            server_id: "srv".into(),
            tool_name: "query".into(),
            description: "External MCP query".into(),
            input_schema: Some(json!({ "type": "object", "properties": {} })),
        };
        let reg = build_default_registry(&[mcp]);
        assert!(reg.get("read_file").is_some());
        assert!(reg.get("mcp_srv_query").is_some());
        assert!(reg
            .get("mcp_srv_query")
            .unwrap()
            .is_untrusted_external());
        assert!(reg.requires_approval(PermissionMode::Ask, "mcp_srv_query", false));
        assert!(!reg.requires_approval(PermissionMode::Bypass, "mcp_srv_query", false));
    }
}
