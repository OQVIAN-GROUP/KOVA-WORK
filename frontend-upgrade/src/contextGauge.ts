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
  if (tokens < 100_000) return `${(tokens / 1000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

export const DEFAULT_CONTEXT_MAX_TOKENS = 250_000;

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