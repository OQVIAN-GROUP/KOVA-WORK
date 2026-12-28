import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStatBatchPaths, formatFileBytes, parseStatManyResult } from '../src/fsStatBatch.ts';

test('buildStatBatchPaths skips dirs, trims, and caps', () => {
  const paths = buildStatBatchPaths([
    { path: '/a', isDir: true },
    { path: ' /b.ts ' },
    { path: '/c.rs' },
  ], 1);
  assert.deepEqual(paths, ['/b.ts']);
});

test('parseStatManyResult and formatFileBytes handle valid and edge inputs', () => {
  const map = parseStatManyResult([['/b.ts', { size: 2048, isDir: false }], ['bad']]);
  assert.deepEqual(map.get('/b.ts'), { size: 2048, isDir: false });
  assert.equal(formatFileBytes(512), '512 B');
  assert.equal(formatFileBytes(2048), '2.0 KB');
  assert.equal(formatFileBytes(2 * 1024 * 1024), '2.0 MB');
});
