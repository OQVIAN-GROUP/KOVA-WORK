import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatBranchPill, parseWorktreeHealth } from '../src/branchPill.ts';

const cleanHealth = {
  branch: 'main',
  ahead: 0,
  behind: 0,
  staged: 0,
  modified: 0,
  untracked: 0,
  clean: true,
};

test('parseWorktreeHealth normalizes camelCase harness health and rejects malformed payloads', () => {
  assert.deepEqual(
    parseWorktreeHealth({ ...cleanHealth, branch: '  main  ', ahead: 2, behind: 1 }),
    { ...cleanHealth, branch: 'main', ahead: 2, behind: 1 },
  );
  assert.deepEqual(
    parseWorktreeHealth({ branch: 'dev', ahead: -1, behind: 'x', staged: 1, modified: 2.5, untracked: null }),
    { branch: 'dev', ahead: 0, behind: 0, staged: 1, modified: 0, untracked: 0, clean: false },
  );
  assert.equal(parseWorktreeHealth(null), null);
  assert.equal(parseWorktreeHealth([]), null);
  assert.equal(parseWorktreeHealth({ branch: '' }), null);
  assert.equal(parseWorktreeHealth({ branch: '   ', clean: true }), null);
  assert.equal(parseWorktreeHealth({ branch: 42 }), null);
});

test('formatBranchPill shows a clean branch and ahead/behind counters', () => {
  const clean = formatBranchPill(cleanHealth);
  assert.equal(clean.label, 'main');
  assert.equal(clean.clean, true);
  assert.equal(clean.detail, 'main · working tree clean');
  assert.equal(clean.ariaLabel, 'Git branch main, working tree clean');

  const tracking = formatBranchPill({ ...cleanHealth, ahead: 2, behind: 1 });
  assert.equal(tracking.label, 'main ↑2 ↓1');
  assert.equal(tracking.clean, true);
  assert.equal(tracking.detail, 'main · 2 ahead, 1 behind · working tree clean');
  assert.equal(tracking.ariaLabel, 'Git branch main, 2 ahead, 1 behind, working tree clean');
});

test('formatBranchPill marks dirty worktrees and tolerates partial counts', () => {
  const dirty = formatBranchPill({
    branch: 'feature/branch-pill',
    ahead: 0,
    behind: 3,
    staged: 2,
    modified: 1,
    untracked: 4,
    clean: false,
  });
  assert.equal(dirty.label, 'feature/branch-pill ↓3');
  assert.equal(dirty.clean, false);
  assert.equal(dirty.detail, 'feature/branch-pill · 3 behind · 1 modified, 2 staged, 4 untracked');

  const inconsistent = formatBranchPill({ ...cleanHealth, modified: 1, clean: true });
  assert.equal(inconsistent.clean, false);
  assert.equal(inconsistent.detail, 'main · 1 modified');
});

test('formatBranchPill returns null when health is unavailable', () => {
  assert.equal(formatBranchPill(null), null);
  assert.equal(formatBranchPill({ ...cleanHealth, branch: '  ' }), null);
});

test('composer footer wires worktree health to a branch pill that opens Git Changes', () => {
  const composer = readFileSync(new URL('../src/HomeComposer.tsx', import.meta.url), 'utf8');
  const ipc = readFileSync(new URL('../src/engineRuntimeIpc.ts', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/components/PromptBar.css', import.meta.url), 'utf8');

  assert.match(ipc, /'harness_worktree_health'/);
  assert.match(ipc, /export interface WorktreeHealth/);
  assert.match(composer, /getWorktreeHealth\(clean\)/);
  assert.match(composer, /parseWorktreeHealth\(raw\)/);
  assert.match(composer, /formatBranchPill\(worktreeHealth\)/);
  assert.match(composer, /onOpenWorkbench\?\.\('changes'\)/);
  assert.match(composer, /capabilities\?\.gitReview/);
  assert.match(composer, /kova-branch-pill/);
  assert.match(composer, /activeFolder, folderTrusted, externalBusy/);
  assert.match(css, /\.kova-branch-pill\s*\{/);
  assert.match(css, /\.kova-branch-pill--dirty \.kova-branch-dot/);
});
