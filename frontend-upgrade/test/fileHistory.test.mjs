import test from 'node:test';
import assert from 'node:assert/strict';
import { groupFileHistory } from '../src/fileHistory.ts';

test('history groups paths by latest edit and numbers individual revisions', () => {
  const changes = [
    { path: 'a', id: '1', diff: 'first' },
    { path: 'b', id: '2', diff: 'other' },
    { path: 'a', id: '3', diff: 'second' },
  ];
  const groups = groupFileHistory(changes);
  assert.deepEqual(groups.map(group => group.path), ['a', 'b']);
  assert.deepEqual(groups[0].revisions.map(({ id, revision, diff }) => [id, revision, diff]), [
    ['3', 2, 'second'], ['1', 1, 'first'],
  ]);
  assert.deepEqual(groupFileHistory([]), []);
});
