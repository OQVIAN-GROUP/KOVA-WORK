import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WORKBENCH_LAUNCHER_ITEMS,
  WORKBENCH_TABS,
  defaultShellForOs,
  formatCompactUsage,
  isSelfFrameUrl,
  normalizeBrowserUrl,
  parentDirWithinRoot,
  relativePathLabel,
  stripAnsi,
  resizeWorkbenchPreference,
  workbenchAllowed,
} from '../src/workbenchLogic.ts';

test('WORKBENCH_TABS lists kits, browser, terminal, computer, files, changes', () => {
  assert.deepEqual(
    WORKBENCH_TABS.map(t => t.id),
    ['kits', 'browser', 'terminal', 'computer', 'files', 'changes'],
  );
  assert.deepEqual(
    WORKBENCH_LAUNCHER_ITEMS.map(item => [item.label, item.id, item.keyCode]),
    [
      ['Kits', 'kits', 'k'],
      ['Review', 'changes', 'r'],
      ['Diff', 'diff', 'd'],
      ['Browser', 'browser', 'b'],
      ['Terminal', 'terminal', 't'],
      ['Open file', 'files', 'p'],
      ['Computer', 'computer', 'c'],
    ],
  );
});

test('normalizeBrowserUrl allows http/https and auto-prefixes loopback vs remote', () => {
  assert.deepEqual(normalizeBrowserUrl('localhost:3000'), { ok: true, url: 'http://localhost:3000/' });
  assert.deepEqual(normalizeBrowserUrl('127.0.0.1:8080/health'), { ok: true, url: 'http://127.0.0.1:8080/health' });
  assert.deepEqual(normalizeBrowserUrl('example.com'), { ok: true, url: 'https://example.com/' });
  assert.deepEqual(normalizeBrowserUrl('https://docs.rs/tauri'), { ok: true, url: 'https://docs.rs/tauri' });
});

test('normalizeBrowserUrl rejects dangerous schemes, credentials, and whitespace', () => {
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<h1>x</h1>',
    'vbscript:msgbox(1)',
    'https://user:pass@example.com',
    'https://example.com/a b',
  ]) {
    const res = normalizeBrowserUrl(bad);
    assert.equal(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
  }
});

test('isSelfFrameUrl detects same-origin self-embedding safely', () => {
  assert.equal(isSelfFrameUrl('http://127.0.0.1:5173/settings', 'http://127.0.0.1:5173'), true);
  assert.equal(isSelfFrameUrl('http://localhost:3000/', 'http://127.0.0.1:5173'), false);
  assert.equal(isSelfFrameUrl('https://example.com', 'null'), false);
});

test('defaultShellForOs maps Windows, macOS, and Linux', () => {
  assert.equal(defaultShellForOs('windows').command, 'powershell.exe');
  assert.equal(defaultShellForOs('macos').command, '/bin/zsh');
  assert.equal(defaultShellForOs('linux').command, '/bin/bash');
});

test('stripAnsi removes ANSI color/control codes and normalizes CRLF', () => {
  assert.equal(stripAnsi('\x1b[32mhello\x1b[0m\r\nworld\r!'), 'hello\nworld!');
  assert.equal(stripAnsi('\x1b]0;title\x07prompt$ '), 'prompt$ ');
});

test('formatCompactUsage formats draft bytes cleanly', () => {
  assert.equal(formatCompactUsage(0), '0 B');
  assert.equal(formatCompactUsage(420), '420 B');
  assert.equal(formatCompactUsage(2048), '2.0K');
  assert.equal(formatCompactUsage(15360), '15K');
  assert.equal(formatCompactUsage(1.5 * 1024 * 1024), '1.5M');
});

test('parentDirWithinRoot clamps navigation strictly inside root', () => {
  assert.equal(parentDirWithinRoot('/repo/src/ui', '/repo'), '/repo/src');
  assert.equal(parentDirWithinRoot('/repo/src', '/repo'), '/repo');
  assert.equal(parentDirWithinRoot('/repo', '/repo'), null);
  assert.equal(parentDirWithinRoot('/etc', '/repo'), null);
  assert.equal(relativePathLabel('/repo/src/ui', '/repo'), '/src/ui');
  assert.equal(relativePathLabel('/repo', '/repo'), '/');
});

test('disabled workbench tools cannot select a browser or review layout', () => {
  const caps = { gitReview: false, files: true, browser: false };
  assert.deepEqual(['changes', 'diff', 'browser', 'launcher', 'files'].filter(view => workbenchAllowed(view, caps)), ['launcher', 'files']);
});

test('the resize handle follows the pane edge on both sides and clamps its preference', () => {
  assert.equal(resizeWorkbenchPreference(500, 24, true), 524);
  assert.equal(resizeWorkbenchPreference(500, 24, false), 476);
  assert.equal(resizeWorkbenchPreference(500, 500, false), 360);
  assert.equal(resizeWorkbenchPreference(500, 500, true), 720);
});

test('closing the workbench skips rendering only after hooks are registered', () => {
  const source = readFileSync(new URL('../src/KovaWorkbench.tsx', import.meta.url), 'utf8');
  const closed = source.indexOf('if (!open) return null;');
  const hooks = [...source.matchAll(/\buse(?:Effect|LayoutEffect|State|Memo|Ref|Callback|Id)\s*(?:<[^;]+?>)?\(/g)];
  assert.ok(closed >= 0 && hooks.length > 0);
  assert.ok(hooks.every(hook => hook.index < closed));
});

test('Workbench options dismissal does not build CSS selectors from React ids', () => {
  const source = readFileSync(new URL('../src/KovaWorkbench.tsx', import.meta.url), 'utf8');
  assert.ok(!source.includes('target.closest(`#${diffId}-tools`)'));
  assert.ok(source.includes('data-kova-workbench-tools'));
});
