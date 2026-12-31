import { safeGetItem, safeRemoveItem, safeSetItem } from './storage.ts';

export const MAX_SAVED_TURNS = 200;
export const MAX_SAVED_TURN_OUTPUT = 512_000;
export const MAX_SAVED_TOOL_CALLS = 200;
export const MAX_SAVED_TOOL_OUTPUT = 32_000;
const SESSION_TURNS_PREFIX = 'kova-session-turns:';

export type SavedTurn = {
  id: string;
  mode: 'cli' | 'engine';
  prompt: string;
  output: string;
  error: string;
  bin: string;
  modelKey?: string;
  images?: { mediaType: string; dataBase64: string }[];
  sessionId?: string;
  endSeq?: number;
  fallbackFrom?: string;
  maxTokensBudget?: number;
  contextTokens?: number;
  contextWindowTokens?: number;
  contextCompactions?: number;
  plan?: string;
  thinking?: string;
  compactStats?: string;
  toolCalls?: { call_id: string; name: string; ok: boolean; output: string; summary?: string; running?: boolean; change?: { path: string; added: number; removed: number; diff: string }; todos?: { id: string; content: string; status: 'pending' | 'in_progress' | 'completed' }[] }[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    contextTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  chainStatus?: 'ok' | 'broken' | 'error';
  startedAt?: number;
  durationMs?: number;
  tokensPerSec?: number;
  status: 'running' | 'done' | 'limited' | 'error';
};

export type SavedSessionThread = {
  engineSessionId: string | null;
  turns: SavedTurn[];
  updatedAtMs: number;
};

function sanitizeScope(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'company';
}

function sanitizeSessionId(chatSessionId: string): string {
  return chatSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function storageKey(scope: string, chatSessionId: string): string {
  return `${SESSION_TURNS_PREFIX}${sanitizeScope(scope)}:${sanitizeSessionId(chatSessionId)}`;
}

function sanitizeToolCalls(raw: unknown): SavedTurn['toolCalls'] {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, MAX_SAVED_TOOL_CALLS).filter(tc => (
    tc && typeof tc === 'object' && !Array.isArray(tc) &&
    typeof (tc as Record<string, unknown>).call_id === 'string' &&
    typeof (tc as Record<string, unknown>).name === 'string' &&
    typeof (tc as Record<string, unknown>).ok === 'boolean' &&
    typeof (tc as Record<string, unknown>).output === 'string'
  )).map(tc => {
    const t = tc as Record<string, unknown>;
    const change = t.change && typeof t.change === 'object' ? t.change as Record<string, unknown> : null;
    const todos = t.todos && Array.isArray(t.todos) ? t.todos.slice(0, MAX_SAVED_TOOL_CALLS).filter((item): item is Record<string, unknown> => (
      item !== null && typeof item === 'object' && !Array.isArray(item)
    )).map(item => ({
      id: typeof item.id === 'string' ? item.id.slice(0, 80) : '',
      content: typeof item.content === 'string' ? item.content.slice(0, 500) : '',
      status: (item.status === 'in_progress' || item.status === 'completed' ? item.status : 'pending') as 'pending' | 'in_progress' | 'completed',
    })) : undefined;
    return {
      call_id: String(t.call_id).slice(0, 120),
      name: String(t.name).slice(0, 80),
      ok: Boolean(t.ok),
      output: String(t.output).slice(0, MAX_SAVED_TOOL_OUTPUT),
      ...(typeof t.summary === 'string' ? { summary: t.summary.slice(0, 300) } : {}),
      ...(change && typeof change.path === 'string' &&
        typeof change.added === 'number' && Number.isSafeInteger(change.added) && change.added >= 0 &&
        typeof change.removed === 'number' && Number.isSafeInteger(change.removed) && change.removed >= 0 && typeof change.diff === 'string'
        ? { change: { path: change.path.slice(0, 1024), added: change.added, removed: change.removed, diff: change.diff.slice(0, 16000) } } : {}),
      ...(todos && typeof todos === 'object' && Array.isArray(todos) ? { todos } : {}),
    };
  });
}

function sanitizeEndSeq(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function sanitizeFallbackFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

function sanitizeMaxTokensBudget(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

function sanitizeTokenCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

function sanitizeUsage(raw: unknown): SavedTurn['usage'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const usage = raw as Record<string, unknown>;
  const cacheReadTokens = sanitizeTokenCount(usage.cacheReadTokens);
  const cacheCreationTokens = sanitizeTokenCount(usage.cacheCreationTokens);
  const contextTokens = sanitizeTokenCount(usage.contextTokens);
  return {
    inputTokens: sanitizeTokenCount(usage.inputTokens),
    outputTokens: sanitizeTokenCount(usage.outputTokens),
    totalTokens: sanitizeTokenCount(usage.totalTokens),
    ...(contextTokens > 0 ? { contextTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
  };
}

function sanitizeTokensPerSec(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

function sanitizeImages(raw: unknown): SavedTurn['images'] {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 4).filter((img): img is { mediaType: string; dataBase64: string } =>
    !!img && typeof img.mediaType === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(img.mediaType) &&
    typeof img.dataBase64 === 'string' && img.dataBase64.length <= 1_400_000 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(img.dataBase64)
  );
}

function sanitizeTurn(raw: unknown): SavedTurn | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.prompt !== 'string') return null;
  const mode = r.mode === 'cli' ? 'cli' : 'engine';
  const interrupted = r.status === 'running';
  const rawStatus = r.status === 'done' || r.status === 'limited' || r.status === 'error' ? r.status : interrupted ? 'error' : 'done';
  const rawError = typeof r.error === 'string' ? r.error : '';
  const errorText = interrupted ? (rawError.trim() ? rawError : 'Interrupted') : rawError;
  const toolCalls = sanitizeToolCalls(r.toolCalls);
  const usage = sanitizeUsage(r.usage);

  return {
    id: r.id.slice(0, 120),
    mode,
    images: sanitizeImages(r.images),
    prompt: r.prompt.slice(0, 262_144),
    output: typeof r.output === 'string' ? r.output.slice(0, MAX_SAVED_TURN_OUTPUT) : '',
    error: errorText.slice(0, 2000),
    bin: typeof r.bin === 'string' ? r.bin.slice(0, 160) : '',
    modelKey: typeof r.modelKey === 'string' ? r.modelKey.slice(0, 256) : undefined,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId.slice(0, 160) : undefined,
    endSeq: sanitizeEndSeq(r.endSeq),
    fallbackFrom: sanitizeFallbackFrom(r.fallbackFrom),
    maxTokensBudget: sanitizeMaxTokensBudget(r.maxTokensBudget),
    contextTokens: sanitizeEndSeq(r.contextTokens),
    contextWindowTokens: sanitizeMaxTokensBudget(r.contextWindowTokens),
    contextCompactions: sanitizeEndSeq(r.contextCompactions),
    plan: typeof r.plan === 'string' ? r.plan.slice(0, 4096) : undefined,
    thinking: typeof r.thinking === 'string' && r.thinking.length > 0 ? r.thinking.slice(0, 64_000) : undefined,
    compactStats: typeof r.compactStats === 'string' && r.compactStats.length > 0 ? r.compactStats.slice(0, 80) : undefined,
    toolCalls,
    usage,
    chainStatus: r.chainStatus === 'ok' || r.chainStatus === 'broken' || r.chainStatus === 'error' ? r.chainStatus : undefined,
    startedAt: typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : undefined,
    durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0
      ? Math.round(r.durationMs)
      : undefined,
    tokensPerSec: sanitizeTokensPerSec(r.tokensPerSec),
    status: rawStatus,
  };
}

export function loadSessionTurns(scope: string, chatSessionId: string | null | undefined): SavedSessionThread {
  if (!chatSessionId) return { engineSessionId: null, turns: [], updatedAtMs: 0 };
  try {
    const raw = safeGetItem(storageKey(scope, chatSessionId));
    if (!raw) return { engineSessionId: null, turns: [], updatedAtMs: 0 };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const turns = Array.isArray(parsed.turns)
      ? parsed.turns.slice(-MAX_SAVED_TURNS).map(sanitizeTurn).filter((t): t is SavedTurn => t !== null)
      : [];
    return {
      engineSessionId: typeof parsed.engineSessionId === 'string' && parsed.engineSessionId.trim()
        ? parsed.engineSessionId.trim().slice(0, 160)
        : null,
      turns,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? parsed.updatedAtMs : 0,
    };
  } catch {
    return { engineSessionId: null, turns: [], updatedAtMs: 0 };
  }
}

/** Resolves the linked SQLite engine session ID for a local chat session row. */
export function resolveEngineSessionId(
  scope: string,
  chatSessionId: string | null | undefined,
  hint?: string | null,
): string | null {
  if (!chatSessionId) return null;
  const saved = loadSessionTurns(scope, chatSessionId);
  if (saved.engineSessionId) return saved.engineSessionId;
  const hinted = typeof hint === 'string' ? hint.trim() : '';
  if (hinted) return hinted;
  for (let i = saved.turns.length - 1; i >= 0; i -= 1) {
    const sid = typeof saved.turns[i]?.sessionId === 'string' ? saved.turns[i].sessionId!.trim() : '';
    if (sid) return sid;
  }
  return null;
}

export function saveSessionTurns(
  scope: string,
  chatSessionId: string | null | undefined,
  engineSessionId: string | null,
  turns: readonly SavedTurn[],
): void {
  if (!chatSessionId) return;
  const trimmed = turns.slice(-MAX_SAVED_TURNS).map(t => {
    const interrupted = t.status === 'running';
    const errorText = interrupted
      ? (t.error.trim() ? t.error : 'Interrupted')
      : t.error;
    return {
      ...t,
      images: sanitizeImages(t.images),
      id: t.id.slice(0, 120),
      prompt: t.prompt.slice(0, 262_144),
      output: t.output.slice(0, MAX_SAVED_TURN_OUTPUT),
      error: errorText.slice(0, 2000),
      bin: t.bin.slice(0, 160),
      sessionId: typeof t.sessionId === 'string' ? t.sessionId.slice(0, 160) : undefined,
      endSeq: sanitizeEndSeq(t.endSeq),
      fallbackFrom: sanitizeFallbackFrom(t.fallbackFrom),
      maxTokensBudget: sanitizeMaxTokensBudget(t.maxTokensBudget),
      thinking: typeof t.thinking === 'string' && t.thinking.length > 0 ? t.thinking.slice(0, 64_000) : undefined,
      compactStats: typeof t.compactStats === 'string' && t.compactStats.length > 0 ? t.compactStats.slice(0, 80) : undefined,
      toolCalls: sanitizeToolCalls(t.toolCalls),
      usage: sanitizeUsage(t.usage),
      durationMs: typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs > 0
        ? Math.round(t.durationMs)
        : undefined,
      tokensPerSec: sanitizeTokensPerSec(t.tokensPerSec),
      status: interrupted ? 'error' : t.status,
    };
  });
  const payload: SavedSessionThread = {
    engineSessionId: engineSessionId ? engineSessionId.slice(0, 160) : null,
    turns: trimmed,
    updatedAtMs: Date.now(),
  };
  safeSetItem(storageKey(scope, chatSessionId), JSON.stringify(payload));
}

export function deleteSessionTurns(scope: string, chatSessionId: string | null | undefined): void {
  if (!chatSessionId) return;
  safeRemoveItem(storageKey(scope, chatSessionId));
}

const COMPACT_MARKER_PREFIX = 'compact-';
const COMPACT_COUNT_RE = /^Compacted (\d+) earlier turns?$/i;
const COMPACT_PREVIEW_LINE_RE = /^-\s+\d+\.\s+(.+)$/;
const MAX_COMPACT_PREVIEWS = 6;
const MAX_COMPACT_PREVIEW_CHARS = 72;

function briefPromptPreview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_COMPACT_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_COMPACT_PREVIEW_CHARS - 1)}…`;
}

/**
 * Pure helper that summarizes older turns into a single compact marker turn
 * while preserving the last `keepLast` turns intact so long threads stay snappy.
 */
export function compactTurns(turns: readonly SavedTurn[], keepLast = 4): SavedTurn[] {
  const keep = Number.isFinite(keepLast) && keepLast >= 0 ? Math.floor(keepLast) : 4;
  if (turns.length <= keep) return [...turns];

  const splitIdx = keep === 0 ? turns.length : turns.length - keep;
  const older = turns.slice(0, splitIdx);
  const recent = keep === 0 ? [] : turns.slice(splitIdx);

  if (older.length === 1 && older[0].id.startsWith(COMPACT_MARKER_PREFIX)) {
    return [...turns];
  }

  let promptCount = 0;
  const previews: string[] = [];
  let lastSessionId: string | undefined;
  let lastEndSeq: number | undefined;

  for (const turn of older) {
    if (turn.sessionId) lastSessionId = turn.sessionId;
    const validEndSeq = sanitizeEndSeq(turn.endSeq);
    if (validEndSeq !== undefined) {
      lastEndSeq = lastEndSeq === undefined ? validEndSeq : Math.max(lastEndSeq, validEndSeq);
    }

    if (turn.id.startsWith(COMPACT_MARKER_PREFIX)) {
      const countMatch = turn.prompt.match(COMPACT_COUNT_RE);
      promptCount += countMatch ? Math.max(1, Number(countMatch[1])) : 1;
      for (const line of turn.output.split('\n')) {
        const previewMatch = line.match(COMPACT_PREVIEW_LINE_RE);
        if (previewMatch && previews.length < MAX_COMPACT_PREVIEWS) {
          previews.push(previewMatch[1]);
        }
      }
      continue;
    }

    promptCount += 1;
    if (previews.length < MAX_COMPACT_PREVIEWS) {
      const preview = briefPromptPreview(turn.prompt);
      if (preview) previews.push(preview);
    }
  }

  const remaining = Math.max(0, promptCount - previews.length);
  const header = `Summary of ${promptCount} earlier turn${promptCount === 1 ? '' : 's'} (last ${recent.length} preserved):`;
  const bullets = previews.map((p, idx) => `- ${idx + 1}. ${p}`);
  if (remaining > 0) bullets.push(`- …and ${remaining} more`);

  const marker: SavedTurn = {
    id: `${COMPACT_MARKER_PREFIX}${older[0]?.id ?? 'head'}-${promptCount}`.slice(0, 120),
    mode: 'engine',
    prompt: `Compacted ${promptCount} earlier turn${promptCount === 1 ? '' : 's'}`,
    output: [header, ...bullets].join('\n'),
    error: '',
    bin: 'compact',
    sessionId: lastSessionId,
    endSeq: lastEndSeq,
    startedAt: older[0]?.startedAt,
    status: 'done',
  };

  return [marker, ...recent];
}

export type KeyedStorage = {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): unknown;
};

/**
 * Removes saved turn buckets under `scope` whose session IDs are no longer in `activeSessionIds`.
 * Leaves other scopes untouched.
 */
export function pruneOrphanedSessionTurns(
  scope: string,
  activeSessionIds: Iterable<string>,
  storage?: KeyedStorage | null,
): number {
  let target: KeyedStorage | null = null;
  if (storage !== undefined) {
    target = storage;
  } else {
    try {
      target = (globalThis.localStorage as KeyedStorage | undefined) ?? null;
    } catch {
      return 0;
    }
  }
  if (!target || typeof target.length !== 'number' || typeof target.key !== 'function' || typeof target.removeItem !== 'function') {
    return 0;
  }
  const prefix = `${SESSION_TURNS_PREFIX}${sanitizeScope(scope)}:`;
  const keep = new Set<string>();
  for (const id of activeSessionIds) {
    if (typeof id !== 'string') continue;
    const safeId = sanitizeSessionId(id);
    if (safeId) keep.add(`${prefix}${safeId}`);
  }
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i);
      if (typeof key === 'string' && key.startsWith(prefix) && !keep.has(key)) {
        toRemove.push(key);
      }
    }
  } catch {
    return 0;
  }
  let removed = 0;
  for (const key of toRemove) {
    try {
      target.removeItem(key);
      removed += 1;
    } catch {
      // Ignore restricted-WebView removal failures.
    }
  }
  return removed;
}
