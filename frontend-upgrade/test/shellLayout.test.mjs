import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { groupThreadsByDate, recentThreadAge, resolveShellLayout } from '../src/shellLayout.ts';

test('tool controls sit below the titlebar and the workbench keeps a separate grid track', () => {
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/astra-shell.css', import.meta.url), 'utf8');
  const header = main.match(/<header className="astra-header"[\s\S]*?<\/header>/)?.[0] ?? '';
  assert.match(header, /className="window-actions"/);
  assert.doesNotMatch(header, /<TeamTools/);
  assert.match(main, /<\/header>\s*\{inChat && <div className="astra-toolstrip">\s*<TeamTools/);
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\) minmax\(0, min\(var\(--kwb-w\), 48%\)\)/);
  assert.match(css, /grid-template-rows: minmax\(0, 46%\) minmax\(0, 1fr\)/);
});

test('shell follows the current surface, restoring focus after activity and tools', () => {
  const start = { inChat: true, inSettings: false, hasThread: false, busy: false, focused: false, workbench: null };
  const thread = { ...start, hasThread: true };
  const focus = { ...thread, focused: true };
  assert.equal(resolveShellLayout(start), 'start');
  assert.equal(resolveShellLayout(thread), 'thread');
  assert.equal(resolveShellLayout(focus), 'focus');
  assert.equal(resolveShellLayout({ ...focus, busy: true }), 'activity');
  assert.equal(resolveShellLayout({ ...focus, busy: true, workbench: 'changes' }), 'review');
  assert.equal(resolveShellLayout({ ...focus, workbench: 'diff' }), 'review');
  assert.equal(resolveShellLayout({ ...focus, workbench: 'browser' }), 'browser');
  assert.equal(resolveShellLayout({ ...focus, workbench: 'files' }), 'tools');
  assert.equal(resolveShellLayout({ ...focus, inChat: false, workbench: 'browser' }), 'workspace');
  assert.equal(resolveShellLayout({ ...focus, inChat: false, inSettings: true, workbench: 'browser' }), 'settings');
});

test('thread dates use the local day boundary and omit empty groups', () => {
  const now = new Date(2026, 11, 28, 0, 15);
  const items = [
    { id: 'today', createdAt: +new Date(2026, 11, 28) },
    { id: 'yesterday', createdAt: +new Date(2026, 11, 27, 23, 59) },
    { id: 'earlier', createdAt: +new Date(2026, 11, 26, 23, 59) },
  ];
  assert.deepEqual(groupThreadsByDate(items, now).map(group => [group.label, group.items.map(item => item.id)]), [
    ['Today', ['today']], ['Yesterday', ['yesterday']], ['Earlier', ['earlier']],
  ]);
  assert.deepEqual(groupThreadsByDate([], now), []);
  assert.equal(recentThreadAge(items[0].createdAt, +now), '15m');
  assert.equal(recentThreadAge(+now + 1000, +now), 'Now');
  assert.equal(recentThreadAge(+now - 3600_000, +now), '1h');
  assert.equal(recentThreadAge(+now - 86400_000, +now), '1d');
});
