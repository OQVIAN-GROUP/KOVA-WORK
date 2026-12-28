/** Pure formatting helpers for the compact run-footer telemetry badge (#371). */

export type RunUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
};

export type RunFooterMetricsInput = {
  status?: string | null;
  usage?: RunUsage | null;
  durationMs?: number | null;
  tokensPerSec?: number | null;
  maxTokensBudget?: number | null;
  fallbackFrom?: string | null;
};

export type RunFooterMetrics = {
  tokensPerSecond: number | null;
  tpsLabel: string | null;
  cachedTokens: number;
  cachedLabel: string | null;
  cacheCreationTokens: number;
  durationMs: number | null;
  totalTokens: number;
  outputTokens: number;
  fallbackFrom: string | null;
  badgeText: string | null;
  tooltip: string;
  ariaLabel: string;
};

const MIN_RATE_WINDOW_MS = 50;
const DEFAULT_MAX_TOKENS_BUDGET = 250_000;

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Compact token counts: 999 -> "999", 2100 -> "2.1k", 100000 -> "100k". */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 100_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(count / 1000)}k`;
}

/** Formats a generation speed, e.g. 48.2 -> "48.2 tok/s". */
export function formatTokensPerSecond(rate: number | null | undefined): string | null {
  const safeRate = positiveNumber(rate);
  if (safeRate === null) return null;
  const rounded = safeRate >= 100 ? `${Math.round(safeRate)}` : safeRate.toFixed(1);
  return `${rounded} tok/s`;
}

/** Formats cached prompt tokens, e.g. 2100 -> "2.1k cached". */
export function formatCachedTokens(tokens: number | null | undefined): string | null {
  const safeTokens = nonNegativeNumber(tokens);
  if (safeTokens <= 0) return null;
  return `${formatTokenCount(safeTokens)} cached`;
}

/**
 * Resolves tokens/sec from an explicit engine rate when available, otherwise
 * derives it from completed-turn usage and elapsed duration.
 */
export function resolveTokensPerSecond(input: RunFooterMetricsInput): number | null {
  const explicit = positiveNumber(input.tokensPerSec);
  if (explicit !== null) return explicit;

  const usage = input.usage;
  if (!usage) return null;
  const outputTokens = nonNegativeNumber(usage.outputTokens);
  const totalTokens = nonNegativeNumber(usage.totalTokens);
  const tokens = outputTokens > 0 ? outputTokens : totalTokens;
  if (tokens <= 0) return null;

  const durationMs = positiveNumber(input.durationMs);
  if (durationMs === null || durationMs < MIN_RATE_WINDOW_MS) return null;
  const rate = tokens / (durationMs / 1000);
  return positiveNumber(rate);
}

/**
 * Builds the subtle footer badge shown after a completed turn. Returns an
 * empty result while the turn is still running or when no telemetry exists.
 */
export function buildRunFooterMetrics(input: RunFooterMetricsInput): RunFooterMetrics {
  const status = typeof input.status === 'string' ? input.status.toLowerCase() : '';
  const usage = input.usage ?? null;
  const outputTokens = nonNegativeNumber(usage?.outputTokens);
  const totalTokens = nonNegativeNumber(usage?.totalTokens);
  const cachedTokens = nonNegativeNumber(usage?.cacheReadTokens);
  const cacheCreationTokens = nonNegativeNumber(usage?.cacheCreationTokens);
  const durationMs = positiveNumber(input.durationMs);
  const fallbackFrom = typeof input.fallbackFrom === 'string' && input.fallbackFrom.trim()
    ? input.fallbackFrom.trim()
    : null;

  const empty: RunFooterMetrics = {
    tokensPerSecond: null,
    tpsLabel: null,
    cachedTokens,
    cachedLabel: null,
    cacheCreationTokens,
    durationMs,
    totalTokens,
    outputTokens,
    fallbackFrom: status === 'running' ? null : fallbackFrom,
    badgeText: null,
    tooltip: '',
    ariaLabel: '',
  };

  if (status === 'running') return empty;

  const tokensPerSecond = resolveTokensPerSecond(input);
  const tpsLabel = formatTokensPerSecond(tokensPerSecond);
  const cachedLabel = formatCachedTokens(cachedTokens);
  const badgeText = [tpsLabel, cachedLabel].filter(Boolean).join(' · ') || null;

  const tipParts: string[] = [];
  const budget = positiveNumber(input.maxTokensBudget) ?? DEFAULT_MAX_TOKENS_BUDGET;
  if (totalTokens > 0) {
    tipParts.push(`${formatTokenCount(outputTokens)} out · ${formatTokenCount(totalTokens)} / ${formatTokenCount(budget)} tok`);
  }
  if (cachedTokens > 0 || cacheCreationTokens > 0) {
    const cacheParts: string[] = [];
    if (cachedTokens > 0) cacheParts.push(`${formatTokenCount(cachedTokens)} read`);
    if (cacheCreationTokens > 0) cacheParts.push(`${formatTokenCount(cacheCreationTokens)} written`);
    tipParts.push(`Prompt cache: ${cacheParts.join(' · ')}`);
  }
  if (durationMs !== null) tipParts.push(`${(durationMs / 1000).toFixed(1)}s`);

  const ariaParts: string[] = [];
  if (tpsLabel) ariaParts.push(`${tpsLabel.replace(' tok/s', '')} tokens per second`);
  if (cachedLabel) ariaParts.push(`${formatTokenCount(cachedTokens)} prompt tokens cached`);
  if (fallbackFrom) ariaParts.push(`switched from ${fallbackFrom}`);

  return {
    ...empty,
    tokensPerSecond,
    tpsLabel,
    cachedLabel,
    badgeText,
    tooltip: tipParts.join(' · '),
    ariaLabel: ariaParts.join(', '),
  };
}
