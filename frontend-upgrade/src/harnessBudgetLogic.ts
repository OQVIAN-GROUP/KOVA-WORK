/** Pure helpers for harness budget limits & loop-guard panel (#385). */

export interface HarnessBudgetState {
  maxTokens: number;
  maxCostUsd: number;
  maxTurns: number;
  raw: Record<string, unknown>;
}

export interface LoopCheckView {
  loopDetected: boolean;
  reason: string;
}

export function parseHarnessBudget(raw: unknown): HarnessBudgetState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const maxTokens = Number(obj.maxTokens ?? obj.max_tokens ?? 0);
  const maxCostUsd = Number(obj.maxCostUsd ?? obj.max_cost_usd ?? 0);
  const maxTurns = Number(obj.maxTurns ?? obj.max_turns ?? 0);
  return {
    maxTokens: Number.isFinite(maxTokens) && maxTokens >= 0 ? maxTokens : 0,
    maxCostUsd: Number.isFinite(maxCostUsd) && maxCostUsd >= 0 ? maxCostUsd : 0,
    maxTurns: Number.isFinite(maxTurns) && maxTurns >= 0 ? maxTurns : 0,
    raw: obj,
  };
}

export function buildBudgetPayload(state: Pick<HarnessBudgetState, 'maxTokens' | 'maxCostUsd' | 'maxTurns'>): Record<string, number> {
  return {
    maxTokens: Math.max(0, Math.round(Number(state.maxTokens) || 0)),
    maxCostUsd: Math.max(0, Number(state.maxCostUsd) || 0),
    maxTurns: Math.max(0, Math.round(Number(state.maxTurns) || 0)),
  };
}

export function parseLoopCheckResult(raw: unknown): LoopCheckView {
  if (!raw || typeof raw !== 'object') return { loopDetected: false, reason: 'No loop detected.' };
  const obj = raw as Record<string, unknown>;
  const loopDetected = Boolean(obj.loopDetected ?? obj.loop_detected ?? obj.isLoop ?? obj.is_loop);
  const reason = typeof obj.reason === 'string' && obj.reason.trim()
    ? obj.reason.trim()
    : loopDetected
      ? 'Repeated action pattern detected.'
      : 'History looks healthy.';
  return { loopDetected, reason };
}
