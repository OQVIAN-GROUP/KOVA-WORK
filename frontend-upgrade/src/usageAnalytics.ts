const metrics = ['runs','turns','inputTokens','outputTokens','cacheReadTokens','cacheHitRatePct','avgTokensPerSec','estimatedCostUsd','estimatedCacheSavingsUsd'] as const;
type Totals = Record<typeof metrics[number], number>;
type Model = Totals & { provider: string; model: string };
function valid(row: unknown): row is Totals {
  return !!row && typeof row === 'object' && metrics.every(k => {
    const n = (row as Totals)[k];
    return Number.isFinite(n) && n >= 0;
  });
}
export function parseUsage(raw: Record<string, unknown>, workspaceId: string | null, days: number) {
  if (raw.workspaceId !== workspaceId || raw.windowDays !== days || !valid(raw.totals) ||
    !Array.isArray(raw.byModel) || !raw.byModel.every(row => typeof row?.provider === 'string' && typeof row?.model === 'string' && valid(row))) {
    throw new Error('Invalid usage report');
  }
  return { totals: raw.totals, models: (raw.byModel as Model[]).slice().sort((a,b) =>
    b.estimatedCostUsd - a.estimatedCostUsd || b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens) };
}
