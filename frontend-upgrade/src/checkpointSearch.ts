/**
 * Pure helpers for the Checkpoints screen search bar and protected-prefix
 * lock badges. Mirrors the backend `checkpoint_search` filtering contract.
 */

export const CHECKPOINT_PROTECTED_PREFIXES = ['release-', 'pin-'] as const;
export type CheckpointProtection = (typeof CHECKPOINT_PROTECTED_PREFIXES)[number];

export function checkpointProtection(label: string): CheckpointProtection | null {
  if (typeof label !== 'string') return null;
  for (const prefix of CHECKPOINT_PROTECTED_PREFIXES) {
    if (label.startsWith(prefix)) return prefix;
  }
  return null;
}

export function isProtectedCheckpoint(label: string): boolean {
  return checkpointProtection(label) !== null;
}

export type CheckpointSearchArgs = {
  query: string | null;
  commitPrefix: string | null;
  repoCwd: string | null;
};

export function checkpointSearchArgs(
  query: string,
  commitPrefix: string,
  repoCwd: string,
): CheckpointSearchArgs {
  return {
    query: query.trim() || null,
    commitPrefix: commitPrefix.trim() || null,
    repoCwd: repoCwd.trim() || null,
  };
}

export function hasCheckpointSearchFilters(query: string, commitPrefix: string): boolean {
  return Boolean(query.trim() || commitPrefix.trim());
}

export function formatCheckpointSearchSummary(count: number, filtering: boolean): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (filtering) return `${safe} matching checkpoint${safe === 1 ? '' : 's'}`;
  return `${safe} checkpoint${safe === 1 ? '' : 's'}`;
}
