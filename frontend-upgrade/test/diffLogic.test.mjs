import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiffFiles, resolveDiffFile, splitDiffLines, unifiedDiffLines } from '../src/diffLogic.ts';

test('parseDiffFiles extracts per-file headers, stats, and body lines', () => {
  const raw = [
    'diff --git a/src/alpha.ts b/src/alpha.ts',
    'index 1111111..2222222 100644',
    '--- a/src/alpha.ts',
    '+++ b/src/alpha.ts',
    '@@ -1,3 +1,3 @@',
    ' unchanged',
    '-old line',
    '+new line',
    ' tail',
    'diff --git a/src/removed.ts b/src/removed.ts',
    'deleted file mode 100644',
    '--- a/src/removed.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-one',
    '-two',
  ].join('\n');

  const files = parseDiffFiles(raw);
  assert.equal(files.length, 2);
  assert.equal(files[0].file, 'src/alpha.ts');
  assert.equal(files[0].adds, 1);
  assert.equal(files[0].dels, 1);
  assert.ok(files[0].lines.includes('@@ -1,3 +1,3 @@'));
  assert.equal(files[1].file, 'src/removed.ts');
  assert.equal(files[1].adds, 0);
  assert.equal(files[1].dels, 2);
  assert.deepEqual(parseDiffFiles('   '), []);
});

test('parseDiffFiles handles paths that contain b/ segments', () => {
  const raw = 'diff --git a/src/b/foo.ts b/src/b/foo.ts\n@@ -1 +1 @@\n-x\n+y\n';
  const files = parseDiffFiles(raw);
  assert.equal(files[0].file, 'src/b/foo.ts');
});

test('parseDiffFiles handles quoted and escaped Git filenames', () => {
  const raw = 'diff --git "a/src/foo bar.ts" "b/src/foo bar.ts"\nindex 1111111..2222222 100644\n--- "a/src/foo bar.ts"\n+++ "b/src/foo bar.ts"\n@@ -1 +1 @@\n-x\n+y\n';
  const files = parseDiffFiles(raw);
  assert.equal(files[0].file, 'src/foo bar.ts');
});

test('splitDiffLines pairs deletions and additions with line numbers', () => {
  const lines = [
    'new file mode 100644',
    '@@ -10,4 +20,5 @@ function demo() {',
    ' keep',
    '-old one',
    '-old two',
    '+new one',
    '+new two',
    '+new three',
    ' tail',
  ];
  const rows = splitDiffLines(lines);
  assert.deepEqual(rows[0], { type: 'meta', text: 'new file mode 100644' });
  assert.deepEqual(rows[1], { type: 'hunk', text: '@@ -10,4 +20,5 @@ function demo() {' });
  assert.deepEqual(rows[2], {
    type: 'row',
    left: { lineNo: 10, text: 'keep', kind: 'context' },
    right: { lineNo: 20, text: 'keep', kind: 'context' },
  });
  assert.deepEqual(rows[3], {
    type: 'row',
    left: { lineNo: 11, text: 'old one', kind: 'del' },
    right: { lineNo: 21, text: 'new one', kind: 'add' },
  });
  assert.deepEqual(rows[4], {
    type: 'row',
    left: { lineNo: 12, text: 'old two', kind: 'del' },
    right: { lineNo: 22, text: 'new two', kind: 'add' },
  });
  assert.deepEqual(rows[5], {
    type: 'row',
    left: null,
    right: { lineNo: 23, text: 'new three', kind: 'add' },
  });
  assert.deepEqual(rows[6], {
    type: 'row',
    left: { lineNo: 13, text: 'tail', kind: 'context' },
    right: { lineNo: 24, text: 'tail', kind: 'context' },
  });
});

test('splitDiffLines handles pure additions, pure deletions, and multiple hunks', () => {
  const added = splitDiffLines(['@@ -0,0 +1,2 @@', '+first', '+second']);
  assert.deepEqual(added.slice(1), [
    { type: 'row', left: null, right: { lineNo: 1, text: 'first', kind: 'add' } },
    { type: 'row', left: null, right: { lineNo: 2, text: 'second', kind: 'add' } },
  ]);

  const removed = splitDiffLines(['@@ -5,2 +5,0 @@', '-a', '-b']);
  assert.deepEqual(removed.slice(1), [
    { type: 'row', left: { lineNo: 5, text: 'a', kind: 'del' }, right: null },
    { type: 'row', left: { lineNo: 6, text: 'b', kind: 'del' }, right: null },
  ]);

  const twoHunks = splitDiffLines(['@@ -1 +1 @@', '-old', '+new', '@@ -9 +9 @@', '-x', '+y']);
  const hunks = twoHunks.filter(row => row.type === 'hunk');
  assert.equal(hunks.length, 2);
  const last = twoHunks[twoHunks.length - 1];
  assert.deepEqual(last, {
    type: 'row',
    left: { lineNo: 9, text: 'x', kind: 'del' },
    right: { lineNo: 9, text: 'y', kind: 'add' },
  });
});

test('resolveDiffFile matches exact, absolute-suffix, partial-suffix, and unique basename paths', () => {
  const files = ['src/a.ts', 'src/sub/b.ts', 'lib/unique.ts', 'other/index.ts', 'src/index.ts'];

  assert.equal(resolveDiffFile('src/a.ts', files), 'src/a.ts');
  assert.equal(resolveDiffFile('./src/a.ts', files), 'src/a.ts');
  assert.equal(resolveDiffFile('C:\\repo\\src\\a.ts', files), 'src/a.ts');
  assert.equal(resolveDiffFile('/mnt/project/src/sub/b.ts', files), 'src/sub/b.ts');
  assert.equal(resolveDiffFile('sub/b.ts', files), 'src/sub/b.ts');
  assert.equal(resolveDiffFile('lib/unique.ts', files), 'lib/unique.ts');
  assert.equal(resolveDiffFile('/tmp/unique.ts', files), 'lib/unique.ts');
});

test('resolveDiffFile returns null for missing or ambiguous paths', () => {
  const files = ['src/a.ts', 'other/a.ts', 'src/index.ts'];
  assert.equal(resolveDiffFile('src/missing.ts', files), null);
  assert.equal(resolveDiffFile('a.ts', files), null);
  assert.equal(resolveDiffFile('', files), null);
  assert.equal(resolveDiffFile(null, files), null);
  assert.equal(resolveDiffFile('src/a.ts', []), null);
});

test('parseDiffFiles decodes Git UTF-8 octal paths', () => {
  const diff = String.raw`diff --git "a/caf\303\251.ts" "b/caf\303\251.ts"
--- "a/caf\303\251.ts"
+++ "b/caf\303\251.ts"
@@ -1 +1 @@
-old
+new`;
  assert.equal(parseDiffFiles(diff)[0].file, 'café.ts');
});

test('unified review keeps header-like edits in order and numbers both sides across hunks', () => {
  const [file] = parseDiffFiles([
    'diff --git a/a.md b/a.md', '@@ -2 +2,2 @@', '--- old', '+++ new', '+extra', '@@ -10 +11 @@', ' tail',
  ].join('\n'));
  assert.deepEqual([file.file, file.adds, file.dels], ['a.md', 2, 1]);
  const rows = unifiedDiffLines(file.lines).filter(r => r.type === 'row');
  assert.deepEqual(rows.map(r => [r.left?.lineNo, r.right?.lineNo, (r.left ?? r.right).text]), [
    [2, undefined, '-- old'], [undefined, 2, '++ new'], [undefined, 3, 'extra'], [10, 11, 'tail'],
  ]);
});
