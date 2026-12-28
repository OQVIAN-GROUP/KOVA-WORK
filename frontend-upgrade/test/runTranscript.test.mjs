import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalShortcut, compactRunDuration, completedAt, detectToolLanguage, isPlainRunShortcut, runClock, summarizeTurnToolActivity, summarizeTurnToolSegments, toolActivityLabel } from '../src/runTranscript.ts';

test('timeline uses known timestamps and never substitutes a live clock for missing history', () => {
  const start = Date.UTC(2026, 11, 28, 4, 16);
  const localDate = new Date(start).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  assert.equal(runClock(start, true)?.label, `${localDate} · ${runClock(start)?.label}`);
  assert.equal(runClock(undefined, true), null);
  assert.equal(runClock(start)?.dateTime, '2026-12-28T04:16:00.000Z');
  assert.equal(runClock(completedAt(start, 60_000))?.dateTime, '2026-12-28T04:17:00.000Z');
  assert.equal(runClock(completedAt(start)), null);
  assert.equal(runClock(Number.MAX_VALUE), null);
  assert.equal(compactRunDuration(500), '<1s');
  assert.equal(compactRunDuration(61_810), '1m 1s');
});

test('tool labels distinguish live actions, search and actual edits', () => {
  assert.deepEqual(toolActivityLabel({ name: 'read_file', running: true }), { label: 'Reading', icon: 'file-text' });
  assert.deepEqual(toolActivityLabel({ name: 'run_command' }, true), { label: 'Searched', icon: 'search' });
  assert.deepEqual(toolActivityLabel({ name: 'custom_change', changed: true }), { label: 'Edited', icon: 'pencil' });
  assert.deepEqual(toolActivityLabel({ name: 'see_other' }), { label: 'see other', icon: 'activity' });
  assert.deepEqual(toolActivityLabel({ name: 'toString' }), { label: 'toString', icon: 'activity' });
});

test('approval hotkeys require visible, scoped focus and leave Enter to native controls', () => {
  const context = { visible: true, scoped: true, allowAcceptEdits: false };
  assert.equal(isPlainRunShortcut({}), true);
  for (const guard of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'defaultPrevented', 'isComposing', 'repeat']) {
    assert.equal(isPlainRunShortcut({ [guard]: true }), false, guard);
  }
  assert.equal(approvalShortcut('Enter', context), null);
  assert.equal(approvalShortcut('y', { ...context, visible: false }), null);
  assert.equal(approvalShortcut('y', { ...context, scoped: false }), null);
  assert.equal(approvalShortcut('y', context), 'approve');
  assert.equal(approvalShortcut('n', context), 'deny');
  assert.equal(approvalShortcut('Escape', context), 'deny');
  assert.equal(approvalShortcut('a', context), null);
  assert.equal(approvalShortcut('a', { ...context, allowAcceptEdits: true }), 'accept_edits');
});

test('summarizeTurnToolActivity produces Claude Code style summaries', () => {
  assert.equal(summarizeTurnToolActivity([]), 'Activity');
  assert.equal(
    summarizeTurnToolActivity([
      { name: 'run_command', summary: 'npm test', running: true },
    ]),
    'Running (npm test)',
  );
  assert.equal(
    summarizeTurnToolActivity([
      { name: 'read_file', summary: 'frontend-upgrade/src/KovaWorkRun.tsx' },
      { name: 'edit_file', summary: 'frontend-upgrade/src/KovaWorkRun.tsx' },
      { name: 'run_command', summary: 'npm test' },
    ]),
    'Explored 1 file (KovaWorkRun.tsx) · Edited 1 file (KovaWorkRun.tsx) · Ran (npm test)',
  );
  assert.equal(
    summarizeTurnToolActivity([
      { name: 'run_command', summary: 'cargo clippy' },
      { name: 'run_command', summary: 'cargo test' },
    ]),
    'Ran 2 commands',
  );
});

test('summarizeTurnToolSegments and detectToolLanguage build structured badges', () => {
  const segs = summarizeTurnToolSegments([
    { name: 'edit_file', summary: 'src/app.py' },
    { name: 'run_command', summary: 'pytest -q' },
    { name: 'read_file', summary: 'src/lib.rs' },
    { name: 'bg_stop', summary: 'dev server' },
  ]);
  assert.deepEqual(segs, [
    { verb: 'Edited', count: '1 file' },
    { verb: 'Ran', count: '1 command' },
    { verb: 'Read', count: '1 file' },
    { verb: 'Finished', count: '1 shell' },
  ]);
  assert.equal(detectToolLanguage('read_file', 'src/main.py')?.code, 'PY');
  assert.equal(detectToolLanguage('edit_file', 'src-tauri/src/lib.rs')?.code, 'RS');
  assert.equal(detectToolLanguage('run_command', 'pytest -q')?.code, 'PY');
  assert.equal(detectToolLanguage('run_command', 'cargo test')?.code, 'RS');
  assert.equal(detectToolLanguage('run_command', 'npm run build')?.code, 'JS');
});
