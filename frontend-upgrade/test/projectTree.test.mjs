import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTreeEntries, PROJECT_TREE_PAGE_SIZE } from '../src/projectTree.ts';

test('project tree lists directories first and omits invalid entry names', () => {
  const entry = (name, isDir = false) => ({ name, isDir, path: '/repo/' + name, size: 0 });
  const entries = projectTreeEntries([
    entry('z.ts'), entry('src', true), entry('..'), entry('.'), entry('a/b'),
    entry('a\\b'), entry('bad\0name'), entry('a.ts'),
  ]);
  assert.deepEqual(entries.map(item => item.name), ['src', 'a.ts', 'z.ts']);
  assert.throws(() => projectTreeEntries(null), /malformed/);
  assert.ok(PROJECT_TREE_PAGE_SIZE > 0);
});
