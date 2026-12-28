type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number };
export type DaemonRun = { runId: string; status: string; done: boolean; usage: Usage };
export type DaemonDashboard = { activeRuns: number; totalRuns: number; runs: DaemonRun[] };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function parseDaemonDashboard(value: unknown): DaemonDashboard | null {
  if (!record(value) || !record(value.metrics) || !record(value.runs)
    || value.metrics.ok !== true || value.runs.ok !== true
    || !count(value.metrics.activeRuns) || !count(value.metrics.totalRuns)
    || !Array.isArray(value.runs.runs)) return null;
  const runs: DaemonRun[] = [];
  for (const run of value.runs.runs) {
    if (!record(run) || typeof run.runId !== 'string' || !run.runId
      || typeof run.status !== 'string' || typeof run.done !== 'boolean' || !record(run.usage)) return null;
    const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = run.usage;
    if (![inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens].every(count)) return null;
    runs.push({ runId: run.runId, status: run.status, done: run.done,
      usage: { inputTokens: inputTokens as number, outputTokens: outputTokens as number,
        cacheReadTokens: cacheReadTokens as number, cacheCreationTokens: cacheCreationTokens as number } });
  }
  return { activeRuns: value.metrics.activeRuns, totalRuns: value.metrics.totalRuns, runs };
}
