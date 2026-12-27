import type { BgProcSummary } from './engineRuntimeIpc.ts';

/** Compact human-readable uptime for background process rows. */
export function formatBgUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return '0s';
  const total = Math.floor(secs);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

export function isBgProcRunning(proc: Pick<BgProcSummary, 'status'>): boolean {
  return typeof proc.status === 'string' && proc.status === 'running';
}

export function countRunningBgProcs(procs: readonly BgProcSummary[]): number {
  let count = 0;
  for (const proc of procs) {
    if (isBgProcRunning(proc)) count += 1;
  }
  return count;
}

export function bgProcStatusTone(status: string): 'running' | 'exited' | 'error' {
  if (status === 'running') return 'running';
  if (status.startsWith('error')) return 'error';
  return 'exited';
}

/** Defensive parser for `engine_bg_list` payloads (keeps UI stable on partial data). */
export function normalizeBgProcs(value: unknown): BgProcSummary[] {
  if (!Array.isArray(value)) return [];
  const out: BgProcSummary[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.status !== 'string') continue;
    const uptime = typeof record.uptimeSecs === 'number' && Number.isFinite(record.uptimeSecs)
      ? Math.max(0, record.uptimeSecs)
      : 0;
    out.push({
      id: record.id,
      status: record.status,
      uptimeSecs: uptime,
      lastLine: typeof record.lastLine === 'string' ? record.lastLine : '',
    });
  }
  return out;
}
