import { modelContextWindow } from './engineRouting.ts';

export type ContextTone = 'ok' | 'warn' | 'danger';

export const CONTEXT_TONE_THRESHOLDS = { warn: 60, danger: 85 };

export function contextToneFromPct(pct: number): ContextTone {
  if (pct >= 85) return 'danger';
  if (pct >= 60) return 'warn';
  return 'ok';
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1000) return `${Math.round(tokens)}`;
  if (tokens < 100_000) return `${Number((tokens / 1000).toFixed(1))}K`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}K`;
  return `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

export const DEFAULT_CONTEXT_MAX_TOKENS = 250_000;

export type SessionContextUsage = { used: number | null; max: number; compacting: boolean; modelKey?: string; breakdown?: number[] };

export function selectedContextUsage(modelKey: string, modelId: string | undefined, usage?: SessionContextUsage) {
  if (!modelKey) return null;
  const matching = usage?.modelKey === modelKey || (usage?.modelKey === undefined && usage?.used === 0) ? usage : undefined;
  const reportedMax = matching && Number.isFinite(matching.max) && matching.max > 0 ? matching.max : 0;
  const max = reportedMax || (modelId ? modelContextWindow(modelId) : 0);
  const used = matching?.used != null && Number.isFinite(matching.used) && matching.used >= 0 ? matching.used : null;
  return { used, max, estimated: !reportedMax && max > 0, compacting: matching?.compacting ?? false, ...(matching?.breakdown ? { breakdown: matching.breakdown } : {}) };
}

// Allocate the reported total using the lengths of the context we can see.
export function estimateContextBreakdown(used: number, turns: Array<{
  prompt: string; output: string; thinking?: string; toolCalls?: Array<{ name: string; output: string }>;
}>, instructions: string): number[] {
  const weights = [0, 0, 0, instructions.length];
  for (const turn of turns) {
    weights[0] += turn.prompt.length + turn.output.length + (turn.thinking?.length ?? 0);
    for (const tool of turn.toolCalls ?? []) {
      weights[tool.name === 'read_file' ? 1 : 2] += tool.name.length + tool.output.length;
    }
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isFinite(used) || used <= 0 || !total) return [0, 0, 0, 0];
  const result = weights.map(weight => Math.floor(Math.floor(used) * weight / total));
  const largest = weights.indexOf(Math.max(...weights));
  result[largest] += Math.floor(used) - result.reduce((sum, count) => sum + count, 0);
  return result;
}

export function resolveContextUsage({
  usedTokens,
  maxTokens,
  draftBytes,
}: {
  usedTokens?: number;
  maxTokens?: number;
  draftBytes: number;
}): {
  used: number;
  max: number;
  pct: number;
  tone: ContextTone;
  ringPct: number;
} {
  const draftTokenEstimate = Math.round(draftBytes / 4);
  const used = usedTokens && usedTokens > 0 ? usedTokens : draftTokenEstimate;
  const max = maxTokens && maxTokens > 0 ? maxTokens : DEFAULT_CONTEXT_MAX_TOKENS;
  const pct = Math.min(100, Math.round((used / max) * 100));
  const tone = contextToneFromPct(pct);
  const ringPct = used > 0 ? Math.max(pct, 3) : pct;
  return { used, max, pct, tone, ringPct };
}
