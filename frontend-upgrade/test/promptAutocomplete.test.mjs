import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SLASH_COMMAND_CATEGORIES,
  groupAutocompleteRows,
  matchRepoFiles,
} from '../src/promptAutocomplete.ts';

test('groupAutocompleteRows orders categories and keeps flat keyboard indices aligned', () => {
  const rows = [
    { key: 'governor', name: '/governor', category: 'Navigation' },
    { key: 'init', name: '/init', category: 'Claude Code' },
    { key: 'web', name: '/web', category: 'ChatGPT/Codex' },
    { key: 'settings', name: '/settings', category: 'Navigation' },
    { key: 'fix', name: '/fix', category: 'Claude Code' },
  ];
  const { rows: flat, groups } = groupAutocompleteRows(rows);
  assert.deepEqual(groups.map(group => group.label), ['Claude Code', 'ChatGPT/Codex', 'Navigation']);
  assert.deepEqual(flat.map(row => row.key), ['init', 'fix', 'web', 'governor', 'settings']);
  assert.deepEqual(
    groups.flatMap(group => group.rows.map(item => [item.row.key, item.flatIndex])),
    [['init', 0], ['fix', 1], ['web', 2], ['governor', 3], ['settings', 4]],
  );
});

test('groupAutocompleteRows falls back to a generic Commands group without categories', () => {
  const { rows, groups } = groupAutocompleteRows([
    { key: 'summarize', name: '/summarize' },
    { key: 'draft', name: '/draft' },
  ]);
  assert.deepEqual(groups.map(group => group.label), ['Commands']);
  assert.deepEqual(rows.map(row => row.key), ['summarize', 'draft']);
  assert.equal(groups[0].rows.length, 2);
});

test('matchRepoFiles ranks path-prefix matches ahead of interior matches and caps results', () => {
  const files = [
    'docs/src/guide.md',
    'packages/app/src/store.ts',
    'README.md',
    'src/App.tsx',
    'src/components/PromptBar.tsx',
  ];
  assert.deepEqual(matchRepoFiles(files, 'src/'), [
    'src/App.tsx',
    'src/components/PromptBar.tsx',
    'docs/src/guide.md',
    'packages/app/src/store.ts',
  ]);
  assert.deepEqual(matchRepoFiles(files, 'Prompt'), ['src/components/PromptBar.tsx']);
  assert.deepEqual(matchRepoFiles(files, 'tsx', 1), ['src/App.tsx']);
  assert.deepEqual(matchRepoFiles(files, ''), []);
  assert.deepEqual(matchRepoFiles(files, './src/App'), ['src/App.tsx']);
  assert.deepEqual(matchRepoFiles(files, '/'), files);
  assert.deepEqual(matchRepoFiles(files, './'), files);
});

test('HomeComposer categorizes slash commands and PromptBar renders grouped options with repo files', () => {
  const composer = readFileSync(new URL('../src/HomeComposer.tsx', import.meta.url), 'utf8');
  const promptBar = readFileSync(new URL('../src/components/PromptBar.tsx', import.meta.url), 'utf8');
  assert.deepEqual([...SLASH_COMMAND_CATEGORIES], ['Claude Code', 'ChatGPT/Codex', 'Navigation']);
  for (const label of SLASH_COMMAND_CATEGORIES) {
    assert.match(composer, new RegExp(`category: '${label}'`));
  }
  assert.match(composer, /category: item\.category/);
  assert.match(composer, /repoPath: rel/);
  assert.doesNotMatch(composer, /repoPath: rel,[\s\S]{0,80}attach: true/);
  assert.match(promptBar, /groupAutocompleteRows<Row>\(filtered\)/);
  assert.match(promptBar, /matchRepoFiles\(/);
  assert.match(promptBar, /className="prompt-bar__group-label"/);
  assert.match(promptBar, /needsLeadingSpace/);
  assert.match(composer, /\{ cmd: '\/memory', category: 'Claude Code', target: \{ kind: 'action', id: 'memory'/);
});
