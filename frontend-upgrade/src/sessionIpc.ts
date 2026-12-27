/** Pure helpers for wiring the SQLite session IPCs into the sidebar and /export (Issue #318). */
import type { ChatSessionItem } from './chatSessions';
import type { SessionSummary } from './engineRuntimeIpc';

export const SESSION_SEARCH_MIN_CHARS = 2;
export const SESSION_SEARCH_DEBOUNCE_MS = 280;
export const SESSION_SEARCH_LIMIT = 20;
export const LOCAL_SESSION_TITLE_MAX_CHARS = 44;

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

/** Strips control characters, collapses whitespace, and caps a session title. */
export function sanitizeSessionTitle(raw: unknown, max = LOCAL_SESSION_TITLE_MAX_CHARS): string {
  const value = typeof raw === 'string' ? raw : '';
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : LOCAL_SESSION_TITLE_MAX_CHARS;
  const clean = value.replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim();
  if (clean.length <= cap) return clean;
  return clean.slice(0, cap).trimEnd();
}

/** Display title for a persisted SQLite summary; keeps the local validation length bound. */
export function truncateSessionTitle(raw: unknown, max = LOCAL_SESSION_TITLE_MAX_CHARS): string {
  const clean = sanitizeSessionTitle(raw, Number.MAX_SAFE_INTEGER);
  if (!clean) return 'Untitled session';
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : LOCAL_SESSION_TITLE_MAX_CHARS;
  return clean.length > cap ? `${clean.slice(0, Math.max(1, cap - 1)).trimEnd()}…` : clean;
}

export function shouldRunSessionSearch(query: string): boolean {
  return query.trim().length >= SESSION_SEARCH_MIN_CHARS;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Validates the camelCase SessionSummary JSON returned by SQLite session IPCs. */
export function parseSessionSummary(value: unknown): SessionSummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim() || r.id.length > 160) return null;
  if (typeof r.workspaceId !== 'string' || typeof r.title !== 'string') return null;
  if (typeof r.repoCwd !== 'string' || typeof r.providerId !== 'string' || typeof r.model !== 'string') return null;
  const headSeq = finiteNumber(r.headSeq);
  const createdAtMs = finiteNumber(r.createdAtMs);
  const updatedAtMs = finiteNumber(r.updatedAtMs);
  if (headSeq === null || createdAtMs === null || updatedAtMs === null) return null;
  const forkedId = r.forkedFromSessionId;
  const forkedSeq = r.forkedFromSeq;
  if (forkedId !== null && forkedId !== undefined && typeof forkedId !== 'string') return null;
  if (forkedSeq !== null && forkedSeq !== undefined && finiteNumber(forkedSeq) === null) return null;
  return {
    id: r.id,
    workspaceId: r.workspaceId,
    title: r.title,
    repoCwd: r.repoCwd,
    providerId: r.providerId,
    model: r.model,
    headSeq,
    forkedFromSessionId: typeof forkedId === 'string' ? forkedId : null,
    forkedFromSeq: typeof forkedSeq === 'number' ? forkedSeq : null,
    createdAtMs,
    updatedAtMs,
  };
}

export function parseSessionSearchResults(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SessionSummary[] = [];
  for (const item of raw) {
    const parsed = parseSessionSummary(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

export function sessionSummaryToChatItem(summary: SessionSummary): ChatSessionItem {
  return {
    id: summary.id,
    title: truncateSessionTitle(summary.title),
    draft: '',
    createdAt: summary.createdAtMs,
    engineSessionId: summary.id,
  };
}

/**
 * Merges deep SQLite search hits with locally filtered sessions. Local rows are
 * kept (so drafts/pins survive) when their engine session matches a hit; hits
 * with no local row become openable sidebar items; local-only matches remain.
 */
export function mergeSessionSearchResults(
  allLocalSessions: readonly ChatSessionItem[],
  localMatchedSessions: readonly ChatSessionItem[],
  sqliteResults: readonly SessionSummary[],
  engineSessionIdFor: (item: ChatSessionItem) => string | null,
): ChatSessionItem[] {
  const out: ChatSessionItem[] = [];
  const includedLocalIds = new Set<string>();
  const includedEngineIds = new Set<string>();

  for (const summary of sqliteResults) {
    const local = allLocalSessions.find(item => item.id === summary.id || engineSessionIdFor(item) === summary.id);
    includedEngineIds.add(summary.id);
    if (local) {
      if (includedLocalIds.has(local.id)) continue;
      includedLocalIds.add(local.id);
      out.push(local);
    } else {
      out.push(sessionSummaryToChatItem(summary));
    }
  }

  for (const item of localMatchedSessions) {
    if (includedLocalIds.has(item.id)) continue;
    const engineId = engineSessionIdFor(item);
    if (engineId && includedEngineIds.has(engineId)) continue;
    includedLocalIds.add(item.id);
    out.push(item);
  }
  return out;
}

/** Prefer the live/hydrated engine session id, then the newest turn's SQLite id. */
export function pickExportSessionId(
  liveEngineSessionId: string | null | undefined,
  turns: ReadonlyArray<{ sessionId?: string }>,
): string | null {
  const live = typeof liveEngineSessionId === 'string' ? liveEngineSessionId.trim() : '';
  if (live) return live;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const sid = typeof turns[i]?.sessionId === 'string' ? turns[i].sessionId!.trim() : '';
    if (sid) return sid;
  }
  return null;
}

export function errorText(reason: unknown, fallback = 'Request failed'): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || fallback;
}
