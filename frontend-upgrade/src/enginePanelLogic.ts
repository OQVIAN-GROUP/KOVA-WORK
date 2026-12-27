import type {
  McpPoolSession,
  MemoryEntrySummary,
  RepoOverviewSummary,
  RuntimeHealth,
  SessionStatsSummary,
} from './engineRuntimeIpc.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function stringList(value: unknown, cap = 200): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string').slice(0, cap);
}

export function parseSessionStats(value: unknown): SessionStatsSummary {
  if (!isRecord(value)) throw new Error('Malformed session stats response.');
  if (typeof value.sessionId !== 'string' || !value.sessionId) {
    throw new Error('Malformed session stats response.');
  }
  if (
    typeof value.title !== 'string' ||
    !isNonNegativeInt(value.totalEvents) ||
    !isNonNegativeInt(value.userTurns) ||
    !isNonNegativeInt(value.assistantTurns) ||
    !isNonNegativeInt(value.toolCalls) ||
    !isNonNegativeInt(value.failedToolCalls) ||
    typeof value.chainValid !== 'boolean'
  ) {
    throw new Error('Malformed session stats response.');
  }
  return {
    sessionId: value.sessionId,
    title: value.title,
    totalEvents: value.totalEvents,
    userTurns: value.userTurns,
    assistantTurns: value.assistantTurns,
    toolCalls: value.toolCalls,
    failedToolCalls: value.failedToolCalls,
    chainValid: value.chainValid,
  };
}

export function formatSessionChainBadge(stats: SessionStatsSummary | null): {
  state: 'live' | 'warn' | 'off';
  label: string;
} {
  if (!stats) return { state: 'off', label: 'No session' };
  return stats.chainValid
    ? { state: 'live', label: 'Chain valid' }
    : { state: 'warn', label: 'Chain broken' };
}

export function parseRuntimeHealth(value: unknown): RuntimeHealth {
  if (!isRecord(value)) throw new Error('Malformed runtime health response.');
  if (
    !isNonNegativeInt(value.activeRuns) ||
    !isNonNegativeInt(value.backgroundProcs) ||
    !isNonNegativeInt(value.warmMcpSessions) ||
    !Array.isArray(value.openBreakers) ||
    !value.openBreakers.every((item): item is string => typeof item === 'string') ||
    typeof value.platform !== 'string'
  ) {
    throw new Error('Malformed runtime health response.');
  }
  return {
    activeRuns: value.activeRuns,
    backgroundProcs: value.backgroundProcs,
    warmMcpSessions: value.warmMcpSessions,
    openBreakers: [...value.openBreakers],
    platform: value.platform,
  };
}

export function parseMcpPoolSessions(value: unknown): McpPoolSession[] {
  if (!Array.isArray(value)) throw new Error('Malformed MCP pool response.');
  const out: McpPoolSession[] = [];
  for (const item of value.slice(0, 100)) {
    if (!isRecord(item)) continue;
    if (
      typeof item.serverId !== 'string' ||
      !item.serverId ||
      typeof item.pid !== 'number' ||
      !Number.isFinite(item.pid) ||
      typeof item.idleSecs !== 'number' ||
      !Number.isFinite(item.idleSecs) ||
      item.idleSecs < 0 ||
      !isNonNegativeInt(item.requestsHandled)
    ) {
      continue;
    }
    out.push({
      serverId: item.serverId,
      pid: Math.floor(item.pid),
      idleSecs: Math.floor(item.idleSecs),
      requestsHandled: item.requestsHandled,
    });
  }
  return out;
}

export function formatMcpPoolSummary(sessions: McpPoolSession[]): string {
  const count = sessions.length;
  return `${count} warm session${count === 1 ? '' : 's'}`;
}

export function parseRepoOverview(value: unknown): RepoOverviewSummary {
  if (!isRecord(value)) throw new Error('Malformed repository overview response.');
  if (
    typeof value.stack !== 'string' ||
    !Array.isArray(value.instructionFiles) ||
    !Array.isArray(value.topLevelEntries) ||
    !Array.isArray(value.npmScripts)
  ) {
    throw new Error('Malformed repository overview response.');
  }
  return {
    stack: value.stack.trim(),
    instructionFiles: stringList(value.instructionFiles, 40),
    topLevelEntries: stringList(value.topLevelEntries, 80),
    npmScripts: stringList(value.npmScripts, 60),
  };
}

export type RepoOverviewChip = {
  kind: 'stack' | 'instruction' | 'script';
  label: string;
  title: string;
};

export function repoOverviewChips(overview: RepoOverviewSummary | null): RepoOverviewChip[] {
  if (!overview) return [];
  const chips: RepoOverviewChip[] = [];
  if (overview.stack.trim()) {
    chips.push({
      kind: 'stack',
      label: `Stack: ${overview.stack.trim()}`,
      title: `Detected project stack: ${overview.stack.trim()}`,
    });
  }
  for (const file of overview.instructionFiles) {
    chips.push({
      kind: 'instruction',
      label: file,
      title: `Repository instruction file: ${file}`,
    });
  }
  for (const script of overview.npmScripts) {
    chips.push({
      kind: 'script',
      label: `npm run ${script}`,
      title: `package.json script: ${script}`,
    });
  }
  return chips;
}

export function parseMemoryEntries(value: unknown): MemoryEntrySummary[] {
  if (!Array.isArray(value)) throw new Error('Malformed memory list response.');
  const out: MemoryEntrySummary[] = [];
  for (const item of value.slice(0, 200)) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.workspaceId !== 'string' ||
      typeof item.scopeTag !== 'string' ||
      typeof item.title !== 'string' ||
      typeof item.content !== 'string' ||
      typeof item.salience !== 'number' ||
      !Number.isFinite(item.salience) ||
      typeof item.accessCount !== 'number' ||
      !Number.isFinite(item.accessCount) ||
      typeof item.createdAtMs !== 'number' ||
      typeof item.updatedAtMs !== 'number'
    ) {
      continue;
    }
    out.push({
      id: item.id,
      workspaceId: item.workspaceId,
      scopeTag: item.scopeTag,
      title: item.title,
      content: item.content,
      salience: item.salience,
      accessCount: Math.floor(item.accessCount),
      createdAtMs: item.createdAtMs,
      updatedAtMs: item.updatedAtMs,
    });
  }
  return out;
}
