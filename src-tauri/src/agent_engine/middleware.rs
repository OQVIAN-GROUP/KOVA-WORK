//! Composable `TurnMiddleware` pipeline for turn-level policy, context budget,
//! untrusted-data taint escalation, and doom-loop protection.
//!
//! Shared by both live execution stages and deterministic offline replay
//! (`src-tauri/src/replay.rs`) so policy changes are tested identically offline.

use super::{is_untrusted_external_tool, requires_approval_with_context, PermissionMode};

/// Directive returned by a middleware stage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MiddlewareAction {
    Continue,
    RequireApproval { reason: String },
    InjectSteering(String),
    RequestCompaction { occupancy_pct: u64 },
    Abort { reason: String },
}

/// Mutable state passed through each middleware stage across a session run.
#[derive(Clone, Debug)]
pub struct TurnMiddlewareState {
    pub turn_index: usize,
    pub permission_mode: PermissionMode,
    pub untrusted_tainted: bool,
    pub untrusted_tainted_turn: Option<usize>,
    pub context_tokens: u64,
    pub model_window: u64,
    pub compact_threshold_pct: u64,
    pub last_call_fingerprint: Option<String>,
    pub consecutive_identical_calls: usize,
}

impl TurnMiddlewareState {
    pub fn new(permission_mode: PermissionMode) -> Self {
        Self {
            turn_index: 0,
            permission_mode,
            untrusted_tainted: false,
            untrusted_tainted_turn: None,
            context_tokens: 0,
            model_window: 0,
            compact_threshold_pct: 85,
            last_call_fingerprint: None,
            consecutive_identical_calls: 0,
        }
    }
}

/// Hook interface implemented by each middleware stage.
pub trait TurnMiddleware: Send + Sync {
    fn name(&self) -> &str;

    fn before_turn(&mut self, state: &mut TurnMiddlewareState) -> MiddlewareAction {
        let _ = state;
        MiddlewareAction::Continue
    }

    fn before_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        canonical_args: &str,
    ) -> MiddlewareAction {
        let _ = (state, tool_name, canonical_args);
        MiddlewareAction::Continue
    }

    fn after_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        ok: bool,
    ) -> MiddlewareAction {
        let _ = (state, tool_name, ok);
        MiddlewareAction::Continue
    }
}

/// Requests proactive compaction when context occupancy crosses the configured
/// percentage threshold of the active model's window.
pub struct ContextBudgetMiddleware;

impl TurnMiddleware for ContextBudgetMiddleware {
    fn name(&self) -> &str {
        "context_budget"
    }

    fn before_turn(&mut self, state: &mut TurnMiddlewareState) -> MiddlewareAction {
        if state.model_window == 0 {
            return MiddlewareAction::Continue;
        }
        let occupancy_pct = state
            .context_tokens
            .saturating_mul(100)
            .checked_div(state.model_window)
            .unwrap_or(0);
        if occupancy_pct >= state.compact_threshold_pct {
            MiddlewareAction::RequestCompaction { occupancy_pct }
        } else {
            MiddlewareAction::Continue
        }
    }
}

/// Tracks untrusted external tool usage and escalates subsequent mutating tool
/// calls to require approval.
pub struct UntrustedTaintMiddleware;

impl TurnMiddleware for UntrustedTaintMiddleware {
    fn name(&self) -> &str {
        "untrusted_taint"
    }

    fn before_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        _canonical_args: &str,
    ) -> MiddlewareAction {
        if requires_approval_with_context(state.permission_mode, tool_name, state.untrusted_tainted)
        {
            let reason = if state.untrusted_tainted {
                format!("Tool '{tool_name}' requires approval after untrusted external data")
            } else {
                format!("Tool '{tool_name}' requires approval under {:?}", state.permission_mode)
            };
            MiddlewareAction::RequireApproval { reason }
        } else {
            MiddlewareAction::Continue
        }
    }

    fn after_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        _ok: bool,
    ) -> MiddlewareAction {
        if is_untrusted_external_tool(tool_name) && !state.untrusted_tainted {
            state.untrusted_tainted = true;
            state.untrusted_tainted_turn = Some(state.turn_index);
        }
        MiddlewareAction::Continue
    }
}

/// Detects repeated identical tool calls and emits steering or abort actions.
pub struct DoomLoopGuardMiddleware {
    pub steer_after: usize,
    pub abort_after: usize,
}

impl Default for DoomLoopGuardMiddleware {
    fn default() -> Self {
        Self {
            steer_after: 3,
            abort_after: 5,
        }
    }
}

impl TurnMiddleware for DoomLoopGuardMiddleware {
    fn name(&self) -> &str {
        "doom_loop_guard"
    }

    fn before_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        canonical_args: &str,
    ) -> MiddlewareAction {
        let fp = format!("{tool_name}:{canonical_args}");
        if state.last_call_fingerprint.as_deref() == Some(fp.as_str()) {
            state.consecutive_identical_calls += 1;
        } else {
            state.last_call_fingerprint = Some(fp);
            state.consecutive_identical_calls = 1;
        }
        if state.consecutive_identical_calls >= self.abort_after {
            MiddlewareAction::Abort {
                reason: format!(
                    "Repeated identical call '{tool_name}' {} times; aborting loop",
                    state.consecutive_identical_calls
                ),
            }
        } else if state.consecutive_identical_calls >= self.steer_after {
            MiddlewareAction::InjectSteering(format!(
                "You have called '{tool_name}' with identical arguments {} times. Change approach or summarize what is blocking progress.",
                state.consecutive_identical_calls
            ))
        } else {
            MiddlewareAction::Continue
        }
    }
}

/// Ordered pipeline of `TurnMiddleware` stages.
#[derive(Default)]
pub struct MiddlewareChain {
    stages: Vec<Box<dyn TurnMiddleware>>,
}

impl MiddlewareChain {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn default_for_run() -> Self {
        let mut chain = Self::new();
        chain.push(Box::new(ContextBudgetMiddleware));
        chain.push(Box::new(UntrustedTaintMiddleware));
        chain.push(Box::new(DoomLoopGuardMiddleware::default()));
        chain
    }

    pub fn push(&mut self, stage: Box<dyn TurnMiddleware>) {
        self.stages.push(stage);
    }

    pub fn names(&self) -> Vec<&str> {
        self.stages.iter().map(|s| s.name()).collect()
    }

    pub fn run_before_turn(&mut self, state: &mut TurnMiddlewareState) -> Vec<MiddlewareAction> {
        self.stages
            .iter_mut()
            .map(|s| s.before_turn(state))
            .filter(|a| *a != MiddlewareAction::Continue)
            .collect()
    }

    pub fn run_before_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        canonical_args: &str,
    ) -> Vec<MiddlewareAction> {
        self.stages
            .iter_mut()
            .map(|s| s.before_tool_call(state, tool_name, canonical_args))
            .filter(|a| *a != MiddlewareAction::Continue)
            .collect()
    }

    pub fn run_after_tool_call(
        &mut self,
        state: &mut TurnMiddlewareState,
        tool_name: &str,
        ok: bool,
    ) -> Vec<MiddlewareAction> {
        self.stages
            .iter_mut()
            .map(|s| s.after_tool_call(state, tool_name, ok))
            .filter(|a| *a != MiddlewareAction::Continue)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_budget_middleware_requests_compaction_at_threshold() {
        let mut mw = ContextBudgetMiddleware;
        let mut state = TurnMiddlewareState::new(PermissionMode::Ask);
        state.model_window = 128_000;
        state.context_tokens = 100_000;
        assert_eq!(mw.before_turn(&mut state), MiddlewareAction::Continue);

        state.context_tokens = 112_000;
        assert_eq!(
            mw.before_turn(&mut state),
            MiddlewareAction::RequestCompaction { occupancy_pct: 87 }
        );
    }

    #[test]
    fn untrusted_taint_middleware_escalates_approval_after_web_fetch() {
        let mut chain = MiddlewareChain::default_for_run();
        let mut state = TurnMiddlewareState::new(PermissionMode::AcceptEdits);
        state.turn_index = 0;

        let _ = chain.run_after_tool_call(&mut state, "web_fetch", true);
        assert!(state.untrusted_tainted);
        assert_eq!(state.untrusted_tainted_turn, Some(0));

        state.turn_index = 1;
        let actions = chain.run_before_tool_call(&mut state, "run_command", "{}");
        assert!(actions
            .iter()
            .any(|a| matches!(a, MiddlewareAction::RequireApproval { .. })));
    }

    #[test]
    fn doom_loop_guard_steers_then_aborts_on_repeated_identical_calls() {
        let mut guard = DoomLoopGuardMiddleware::default();
        let mut state = TurnMiddlewareState::new(PermissionMode::Ask);

        assert_eq!(
            guard.before_tool_call(&mut state, "read_file", r#"{"path":"a.rs"}"#),
            MiddlewareAction::Continue
        );
        assert_eq!(
            guard.before_tool_call(&mut state, "read_file", r#"{"path":"a.rs"}"#),
            MiddlewareAction::Continue
        );
        assert!(matches!(
            guard.before_tool_call(&mut state, "read_file", r#"{"path":"a.rs"}"#),
            MiddlewareAction::InjectSteering(_)
        ));
        assert!(matches!(
            guard.before_tool_call(&mut state, "read_file", r#"{"path":"a.rs"}"#),
            MiddlewareAction::InjectSteering(_)
        ));
        assert!(matches!(
            guard.before_tool_call(&mut state, "read_file", r#"{"path":"a.rs"}"#),
            MiddlewareAction::Abort { .. }
        ));
    }
}
