import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/KovaWorkbench.tsx', import.meta.url), 'utf8');

test('workbench discards stale file requests on navigation and workspace changes', () => {
  const list = source.slice(source.indexOf('const loadDir ='), source.indexOf('async function openFile'));
  assert.match(list, /const request = \+\+directoryRequest\.current/);
  assert.match(list, /request !== directoryRequest\.current/);
  assert.match(list, /\+\+directoryRequest\.current; \+\+previewRequest\.current/);
  assert.match(list, /repoWorkspace === workspaceId/);
  assert.doesNotMatch(list, /fs_stat_many/);
  const preview = source.slice(source.indexOf('async function openFile'), source.indexOf('const refreshDiff'));
  assert.match(preview, /request !== previewRequest\.current/);
  assert.match(preview, /request === previewRequest\.current/);
});
