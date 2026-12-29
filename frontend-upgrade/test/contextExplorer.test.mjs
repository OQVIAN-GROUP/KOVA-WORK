import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_MAX_ITEMS,
  CONTEXT_MAX_PREVIEW_LINES,
  CONTEXT_MAX_SYNTAX_CHARS,
  MALFORMED_FUNCTION_EDGES,
  MALFORMED_OUTLINE,
  MALFORMED_RELATED_FILES,
  MALFORMED_REPO_MAP,
  MALFORMED_SLICE,
  MALFORMED_SYMBOLS,
  MALFORMED_SYNTAX,
  formatSavedPct,
  groupFunctionEdges,
  normalizeExtension,
  outlineLines,
  parseFunctionEdges,
  parseOutline,
  parseRelatedFiles,
  parseRepoMap,
  parseSlice,
  parseSymbolHits,
  parseSyntaxCheck,
  previewSyntaxLines,
  repoMapLines,
  sanitizeContextError,
  sliceWindowForLine,
  syntaxErrorLines,
  validateRelativePath,
  validateRepoCwd,
  validateSymbolQuery,
  validateSyntaxContent,
} from '../src/contextExplorer.ts';

test('relative path validation blocks traversal, absolute and drive paths', () => {
  assert.equal(validateRelativePath('  src-tauri/src/lib.rs  '), 'src-tauri/src/lib.rs');
  assert.equal(validateRelativePath('frontend-upgrade/src/App.tsx'), 'frontend-upgrade/src/App.tsx');
  for (const bad of ['', '   ', '../secret.rs', 'src/../secret.rs', 'src\\..\\secret.rs', '/etc/passwd', '\\\\server\\share', 'C:\\Windows\\win.ini', 'c:/secret', 'src/\0/file']) {
    assert.throws(() => validateRelativePath(bad), Error, `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.throws(() => validateRelativePath('a'.repeat(600)), /valid relative file path/i);
  assert.throws(() => validateRelativePath(42), /relative file path/i);
});

test('repo and extension validation bound inputs', () => {
  assert.equal(validateRepoCwd(undefined), null);
  assert.equal(validateRepoCwd(''), null);
  assert.equal(validateRepoCwd('  /home/user/repo  '), '/home/user/repo');
  assert.throws(() => validateRepoCwd('repo\0bad'), /valid repository path/i);
  assert.throws(() => validateRepoCwd('x'.repeat(1100)), /valid repository path/i);
  assert.equal(normalizeExtension('.TSX'), 'tsx');
  assert.equal(normalizeExtension('json'), 'json');
  assert.throws(() => normalizeExtension(''));
  assert.throws(() => normalizeExtension('../rs'));
  assert.throws(() => normalizeExtension('x'.repeat(20)));
});

test('syntax content validation enforces non-empty and byte/character cap', () => {
  assert.equal(validateSyntaxContent('fn main() {}'), 'fn main() {}');
  assert.throws(() => validateSyntaxContent('   '), /paste code/i);
  assert.throws(() => validateSyntaxContent('x'.repeat(CONTEXT_MAX_SYNTAX_CHARS + 1)), /256 KB/i);
  assert.throws(() => validateSyntaxContent('ok\0bad'), /NUL/i);
});

test('dependency graph guard accepts valid data and rejects malformed or escaped paths', () => {
  const payload = {
    target: 'src/main.ts',
    imports: ['src/api.ts'],
    importedBy: ['src/app.tsx'],
    transitive: ['src/util.ts'],
  };
  const parsed = parseRelatedFiles(payload);
  assert.deepEqual(parsed, payload);
  assert.notEqual(parsed.imports, payload.imports);

  assert.equal(parseRelatedFiles({ ...payload, imports: [] }).imports.length, 0);
  for (const bad of [
    null,
    [],
    { ...payload, target: '../escape.ts' },
    { ...payload, target: '/etc/passwd' },
    { ...payload, imports: 'nope' },
    { ...payload, imports: ['../escape.ts'] },
    { ...payload, imports: ['/abs.ts'] },
  ]) {
    assert.throws(() => parseRelatedFiles(bad), new RegExp(MALFORMED_RELATED_FILES.slice(0, 20)));
  }

  // Long dependency lists are accepted and capped to CONTEXT_MAX_ITEMS (uncapped from 200).
  const many = Array.from({ length: CONTEXT_MAX_ITEMS + 5 }, (_, i) => `src/f${i}.ts`);
  const capped = parseRelatedFiles({ ...payload, transitive: many });
  assert.equal(capped.transitive.length, CONTEXT_MAX_ITEMS);
  assert.equal(capped.transitive[0], 'src/f0.ts');
  assert.equal(capped.transitive[CONTEXT_MAX_ITEMS - 1], `src/f${CONTEXT_MAX_ITEMS - 1}.ts`);
});

test('outline guard validates stats and exact savedPct bounds', () => {
  const payload = {
    path: 'src/lib.rs',
    totalLines: 100,
    outlineLines: 12,
    originalBytes: 4096,
    outlineBytes: 1024,
    savedPct: 75,
    outline: 'L1: pub fn alpha()\nL20: pub struct Thing',
  };
  assert.deepEqual(parseOutline(payload), payload);
  assert.equal(formatSavedPct(75), '75.00% saved');
  assert.equal(formatSavedPct(12.345), '12.35% saved');
  assert.equal(formatSavedPct(Number.NaN), '0.00% saved');
  assert.deepEqual(outlineLines(payload.outline), ['L1: pub fn alpha()', 'L20: pub struct Thing']);

  for (const bad of [
    null,
    { ...payload, path: '../lib.rs' },
    { ...payload, totalLines: -1 },
    { ...payload, originalBytes: 1.5 },
    { ...payload, savedPct: 101 },
    { ...payload, savedPct: Number.NaN },
    { ...payload, outline: 'L1: x\0bad' },
    { ...payload, outlineLines: '12' },
  ]) {
    assert.throws(() => parseOutline(bad), new RegExp(MALFORMED_OUTLINE.slice(0, 20)));
  }
});

test('syntax check guard validates issue lines and ok consistency', () => {
  const ok = parseSyntaxCheck({ ok: true, language: 'rs', errors: [] });
  assert.deepEqual(ok, { ok: true, language: 'rs', errors: [] });
  const failed = parseSyntaxCheck({
    ok: false,
    language: 'json',
    errors: [{ line: 2, message: 'expected value at line 2' }],
  });
  assert.equal(failed.ok, false);
  assert.deepEqual([...syntaxErrorLines(failed)], [2]);

  for (const bad of [
    null,
    { ok: true, language: 'rs', errors: [{ line: 1, message: 'x' }] },
    { ok: false, language: 'rs', errors: [] },
    { ok: false, language: 'rs', errors: [{ line: 0, message: 'x' }] },
    { ok: false, language: 'rs', errors: [{ line: 1.5, message: 'x' }] },
    { ok: false, language: 'rs', errors: [{ line: 1, message: '' }] },
    { ok: false, language: '../bad', errors: [] },
  ]) {
    assert.throws(() => parseSyntaxCheck(bad), new RegExp(MALFORMED_SYNTAX.slice(0, 20)));
  }
});

test('context errors stay readable and scrub host paths', () => {
  assert.equal(
    sanitizeContextError(new Error('traversal rejected: ../secret')),
    'Path must be relative and stay inside the repository root.',
  );
  assert.equal(
    sanitizeContextError('target path escapes repository root'),
    'Path must be relative and stay inside the repository root.',
  );
  assert.equal(
    sanitizeContextError('failed resolving /home/tanjidur/private/repo/secret.rs: No such file'),
    'The requested file could not be found inside the repository.',
  );
  assert.equal(
    sanitizeContextError('repo_cwd does not exist or is not a directory'),
    'Repository path is invalid or unavailable.',
  );
  assert.equal(
    sanitizeContextError('Command ox_outline not found'),
    'This backend build does not expose the requested context command yet.',
  );
  assert.equal(
    sanitizeContextError('backend crashed reading /home/tanjidur/secret/file and C:\\Users\\me\\secret'),
    'backend crashed reading [path] and [path]',
  );
  assert.ok(sanitizeContextError('x'.repeat(1000)).length <= 240);
  assert.equal(sanitizeContextError(''), 'The context request failed. Try again.');
});

test('syntax preview is bounded and marks only requested lines', () => {
  // Default bound is CONTEXT_MAX_PREVIEW_LINES (now 2000, previously 400).
  const many = Array.from({ length: CONTEXT_MAX_PREVIEW_LINES + 50 }, (_, i) => `line ${i + 1}`).join('\n');
  const preview = previewSyntaxLines(many);
  assert.equal(preview.lines.length, CONTEXT_MAX_PREVIEW_LINES);
  assert.equal(preview.truncated, true);
  assert.equal(preview.lines[0], 'line 1');
  assert.equal(preview.lines[CONTEXT_MAX_PREVIEW_LINES - 1], `line ${CONTEXT_MAX_PREVIEW_LINES}`);
  // An explicit maxLines still bounds the preview and reports truncation.
  const custom = previewSyntaxLines(many, 400);
  assert.equal(custom.lines.length, 400);
  assert.equal(custom.truncated, true);
  assert.equal(previewSyntaxLines('one\ntwo').truncated, false);
  assert.deepEqual([...syntaxErrorLines({ ok: false, language: 'rs', errors: [{ line: 3, message: 'bad' }, { line: 3, message: 'duplicate' }] })], [3]);
});

test('malformed context errors also redact host paths', () => {
  const message = sanitizeContextError('Malformed response from /home/user/private/file.rs');
  assert.equal(message, 'Malformed response from [path]');
});

test('repo map parsing and helpers', () => {
  const mapPayload = {
    filesScanned: 247,
    bytes: 128456,
    truncated: false,
    cached: false,
    map: 'L1: func1()\nL10: func2()\nL42: func3()',
  };
  const parsed = parseRepoMap(mapPayload);
  assert.deepEqual(parsed, {
    filesScanned: 247,
    bytes: 128456,
    truncated: false,
    cached: false,
    map: 'L1: func1()\nL10: func2()\nL42: func3()',
  });
  assert.equal(repoMapLines('L1: a\nL2: b').length, 2);
  const lines = repoMapLines('L1: a\n\nL2: b');
  assert.equal(lines.length, 2);
});

test('symbol search parsing and helpers', () => {
  const hitsPayload = [
    { file: 'src/lib.rs', line: 5, signature: 'pub fn resolve' },
    { file: 'src/main.rs', line: 12, signature: 'pub fn main' },
  ];
  const parsed = parseSymbolHits(hitsPayload);
  assert.deepEqual(parsed, [
    { file: 'src/lib.rs', line: 5, signature: 'pub fn resolve' },
    { file: 'src/main.rs', line: 12, signature: 'pub fn main' },
  ]);
  assert.deepEqual(parseSymbolHits([]), []);
  assert.throws(() => parseSymbolHits([{ file: '../escape.rs', line: 1, signature: 'x' }]), new RegExp(MALFORMED_SYMBOLS.slice(0, 20)));
});

test('function edges parsing and helpers', () => {
  const edgesPayload = [
    { caller: 'fn_a', callee: 'fn_b', file: 'src/scheduler.rs', line: 15 },
    { caller: 'fn_a', callee: 'fn_c', file: 'src/scheduler.rs', line: 28 },
  ];
  const parsed = parseFunctionEdges(edgesPayload);
  assert.deepEqual(parsed, edgesPayload);
  assert.deepEqual(parseFunctionEdges([]), []);
  const grouped = groupFunctionEdges(parsed);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].caller, 'fn_a');
  assert.equal(grouped[0].callees.length, 2);
  assert.throws(() => parseFunctionEdges([{ caller: '', callee: 'fn_b', file: 'x', line: 1 }]), new RegExp(MALFORMED_FUNCTION_EDGES.slice(0, 20)));
  assert.throws(() => parseFunctionEdges([{ caller: 'fn_a', callee: 'fn_b', file: '../escape.rs', line: 1 }]), new RegExp(MALFORMED_FUNCTION_EDGES.slice(0, 20)));
});

test('code slice parsing and helpers', () => {
  const slicePayload = {
    path: 'src/context.rs',
    startLine: 5,
    endLine: 12,
    totalLines: 47,
    content: 'fn main() {\\n    resolve();\\n    render();\\n}',
  };
  const parsed = parseSlice(slicePayload);
  assert.deepEqual(parsed, slicePayload);
  const window = sliceWindowForLine(10, 47, 10);
  assert.equal(window.startLine, 1);
  assert.equal(window.endLine, 20);
  const window2 = sliceWindowForLine(1, 47, 10);
  assert.equal(window2.startLine, 1);
  assert.equal(window2.endLine, 11);
  assert.throws(() => parseSlice({}), new RegExp(MALFORMED_SLICE.slice(0, 20)));
});

test('slice window line clamping', () => {
  const oneLine = sliceWindowForLine(1, 1, 5);
  assert.equal(oneLine.startLine, 1);
  assert.equal(oneLine.endLine, 1);
  const beyondTotal = sliceWindowForLine(100, 10, 5);
  assert.equal(beyondTotal.startLine, 5);
  assert.equal(beyondTotal.endLine, 10);
});

test('malformed new context payloads', () => {
  assert.throws(() => parseRepoMap(null), new RegExp(MALFORMED_REPO_MAP.slice(0, 20)));
  assert.throws(() => parseRepoMap([]), new RegExp(MALFORMED_REPO_MAP.slice(0, 20)));
  assert.throws(() => parseSymbolHits(null), new RegExp(MALFORMED_SYMBOLS.slice(0, 20)));
  assert.throws(() => parseFunctionEdges(null), new RegExp(MALFORMED_FUNCTION_EDGES.slice(0, 20)));
  assert.throws(() => parseSlice(null), new RegExp(MALFORMED_SLICE.slice(0, 20)));
  assert.throws(() => parseSlice([]), new RegExp(MALFORMED_SLICE.slice(0, 20)));
  assert.deepEqual(parseSymbolHits([]), []);
  assert.deepEqual(parseFunctionEdges([]), []);
  assert.throws(() => validateSymbolQuery(''), /symbol name/i);
  assert.equal(validateSymbolQuery('  foo  '), 'foo');
});
