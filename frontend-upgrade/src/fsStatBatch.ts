/** Pure helpers for batching file metadata lookups via `fs_stat_many` (#383). */

export interface StatBatchEntry {
  path: string;
  isDir?: boolean;
}

export interface StatInfoLite {
  size: number;
  isDir: boolean;
}

export function buildStatBatchPaths(entries: readonly StatBatchEntry[], limit = 100): string[] {
  const cap = Math.max(0, limit);
  const out: string[] = [];
  for (const entry of entries) {
    if (out.length >= cap) break;
    if (entry.isDir) continue;
    const clean = entry.path.trim();
    if (clean) out.push(clean);
  }
  return out;
}

export function parseStatManyResult(raw: unknown): Map<string, StatInfoLite> {
  const map = new Map<string, StatInfoLite>();
  if (!Array.isArray(raw)) return map;
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const path = typeof row[0] === 'string' ? row[0] : '';
    const info = row[1] as { size?: unknown; isDir?: unknown; is_dir?: unknown } | null;
    if (!path || !info || typeof info !== 'object') continue;
    const size = typeof info.size === 'number' && Number.isFinite(info.size) && info.size >= 0 ? info.size : 0;
    const isDir = Boolean(info.isDir ?? info.is_dir);
    map.set(path, { size, isDir });
  }
  return map;
}

export function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
