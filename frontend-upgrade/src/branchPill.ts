import type { WorktreeHealth } from './engineRuntimeIpc.ts';

export interface BranchPill {
  branch: string;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  clean: boolean;
  label: string;
  detail: string;
  ariaLabel: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Accepts the `harness_worktree_health` payload (camelCase from Rust) and
 * returns null for malformed or non-git responses so callers can hide the pill.
 */
export function parseWorktreeHealth(value: unknown): WorktreeHealth | null {
  if (!isRecord(value)) return null;
  if (typeof value.branch !== 'string') return null;
  const branch = value.branch.trim();
  if (!branch) return null;

  const ahead = count(value.ahead);
  const behind = count(value.behind);
  const staged = count(value.staged);
  const modified = count(value.modified);
  const untracked = count(value.untracked);
  const clean = typeof value.clean === 'boolean'
    ? value.clean
    : staged === 0 && modified === 0 && untracked === 0;

  return { branch, ahead, behind, staged, modified, untracked, clean };
}

export function formatBranchPill(health: WorktreeHealth | null): BranchPill | null {
  if (!health) return null;
  const branch = health.branch.trim();
  if (!branch) return null;

  const ahead = count(health.ahead);
  const behind = count(health.behind);
  const staged = count(health.staged);
  const modified = count(health.modified);
  const untracked = count(health.untracked);
  const clean = health.clean && staged === 0 && modified === 0 && untracked === 0;

  const parts = [branch];
  if (ahead > 0) parts.push(`↑${ahead}`);
  if (behind > 0) parts.push(`↓${behind}`);

  const tracking: string[] = [];
  if (ahead > 0) tracking.push(`${ahead} ahead`);
  if (behind > 0) tracking.push(`${behind} behind`);

  const changes: string[] = [];
  if (modified > 0) changes.push(`${modified} modified`);
  if (staged > 0) changes.push(`${staged} staged`);
  if (untracked > 0) changes.push(`${untracked} untracked`);

  const state = changes.length > 0 ? changes.join(', ') : 'working tree clean';
  const detail = [branch, tracking.join(', '), state].filter(Boolean).join(' · ');
  const ariaLabel = [`Git branch ${branch}`, ...tracking, state].join(', ');

  return {
    branch,
    ahead,
    behind,
    staged,
    modified,
    untracked,
    clean,
    label: parts.join(' '),
    detail,
    ariaLabel,
  };
}
