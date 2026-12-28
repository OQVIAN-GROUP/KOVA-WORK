/** Pure helpers for grouped `/` slash commands and `@path/` repo file autocomplete. */

export const SLASH_COMMAND_CATEGORIES = ['Claude Code', 'ChatGPT/Codex', 'Navigation'] as const;
export type SlashCommandCategory = (typeof SLASH_COMMAND_CATEGORIES)[number];

export interface AutocompleteGroup<T> {
  key: string;
  label: string;
  rows: Array<{ row: T; flatIndex: number }>;
}

/**
 * Buckets filtered autocomplete rows by their `category` while keeping the flat
 * keyboard-navigation order aligned with the rendered group order.
 */
export function groupAutocompleteRows<T extends { key: string; category?: string }>(
  rows: readonly T[],
  categoryOrder: readonly string[] = SLASH_COMMAND_CATEGORIES,
  fallbackLabel = 'Commands',
): { rows: T[]; groups: AutocompleteGroup<T>[] } {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const label = row.category?.trim() || fallbackLabel;
    const bucket = buckets.get(label);
    if (bucket) bucket.push(row);
    else buckets.set(label, [row]);
  }
  const order = new Map(categoryOrder.map((label, index) => [label, index]));
  const labels = [...buckets.keys()].sort((a, b) => {
    const ai = order.get(a);
    const bi = order.get(b);
    if (ai === undefined && bi === undefined) return 0;
    if (ai === undefined) return 1;
    if (bi === undefined) return -1;
    return ai - bi;
  });

  const flat: T[] = [];
  const groups: AutocompleteGroup<T>[] = [];
  for (const label of labels) {
    const rows = buckets.get(label) ?? [];
    const group: AutocompleteGroup<T> = { key: label, label, rows: [] };
    for (const row of rows) {
      group.rows.push({ row, flatIndex: flat.length });
      flat.push(row);
    }
    groups.push(group);
  }
  return { rows: flat, groups };
}

/**
 * Matches repo-relative file paths for an `@path/` query.
 * Prefix matches on the full path rank first, then filename prefix, then
 * interior path-segment matches, then plain substring matches.
 */
export function matchRepoFiles(paths: readonly string[], query: string, limit = 40): string[] {
  if (limit <= 0) return [];
  const raw = query.trim().replace(/\\/g, '/');
  if (!raw) return [];
  const normalized = raw.replace(/^(?:\.?\/)+/, '').toLowerCase();
  if (!normalized) return paths.slice(0, limit);

  const scored: Array<{ path: string; score: number; index: number }> = [];
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index];
    const lower = path.toLowerCase();
    let score = -1;
    if (lower.startsWith(normalized)) {
      score = 0;
    } else {
      const base = lower.slice(lower.lastIndexOf('/') + 1);
      if (base.startsWith(normalized)) score = 1;
      else if (lower.includes(`/${normalized}`)) score = 2;
      else if (lower.includes(normalized)) score = 3;
    }
    if (score >= 0) scored.push({ path, score, index });
  }
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map(item => item.path);
}
