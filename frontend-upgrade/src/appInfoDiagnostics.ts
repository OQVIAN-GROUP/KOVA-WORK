/** Pure helpers for About runtime info (`app_info`) & Daemon `/metrics` + `/runs` (#386). */

export interface AppInfoView {
  name: string;
  version: string;
  os: string;
  arch: string;
}

export interface DaemonMetricsSummary {
  running: boolean;
  runsCount: number;
  requestsTotal: number;
  errorsTotal: number;
}

export function parseAppInfo(raw: unknown): AppInfoView | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'KOVA AGENT';
  const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : 'unknown';
  const os = typeof obj.os === 'string' ? obj.os : typeof obj.platform === 'string' ? obj.platform : 'unknown';
  const arch = typeof obj.arch === 'string' ? obj.arch : 'unknown';
  return { name, version, os, arch };
}

export function summarizeDaemonMetrics(raw: unknown): DaemonMetricsSummary {
  if (!raw || typeof raw !== 'object') {
    return { running: false, runsCount: 0, requestsTotal: 0, errorsTotal: 0 };
  }
  const obj = raw as Record<string, unknown>;
  const running = Boolean(obj.running ?? obj.status === 'running');
  const runs = Array.isArray(obj.runs) ? obj.runs.length : Number(obj.runsCount ?? obj.runs_count ?? 0);
  const metrics = obj.metrics && typeof obj.metrics === 'object' ? (obj.metrics as Record<string, unknown>) : obj;
  const requestsTotal = Number(metrics.requestsTotal ?? metrics.requests_total ?? 0);
  const errorsTotal = Number(metrics.errorsTotal ?? metrics.errors_total ?? 0);
  return {
    running,
    runsCount: Number.isFinite(runs) && runs >= 0 ? runs : 0,
    requestsTotal: Number.isFinite(requestsTotal) && requestsTotal >= 0 ? requestsTotal : 0,
    errorsTotal: Number.isFinite(errorsTotal) && errorsTotal >= 0 ? errorsTotal : 0,
  };
}
