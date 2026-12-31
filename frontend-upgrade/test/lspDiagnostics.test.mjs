import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLspQuery, lspLocations, parseLspReport } from '../src/lspDiagnostics.ts';

const diagnostic = { file: 'src/App.tsx', line: 18, column: 4, severity: 'error', message: 'Type mismatch', source: 'tsc' };
const report = { ok: false, toolsRun: ['tsc'], toolsSkipped: ['rustc'], errorCount: 1, warningCount: 0, diagnostics: [diagnostic] };

test('compiler reports preserve normalized locations and skipped tools', () => {
  assert.deepEqual(parseLspReport(report), report);
  assert.deepEqual(parseLspReport({ ...report, ok: true, toolsRun: [], toolsSkipped: ['rustc', 'tsc'],
    errorCount: 0, diagnostics: [] }).toolsRun, []);
  assert.equal(parseLspReport({ ...report, diagnostics: [{ ...diagnostic, file: 'src\\App.tsx' }] }).diagnostics[0].file, 'src/App.tsx');
  assert.equal(parseLspReport({ ...report, diagnostics: [{ ...diagnostic, file: '/home/user/App.tsx' }] }).diagnostics[0].file, '[path]');
});

test('compiler reports reject malformed locations, counts and tool names', () => {
  for (const bad of [null, { ...report, errorCount: 0 }, { ...report, ok: true },
    { ...report, toolsRun: ['unknown'] }, { ...report, toolsSkipped: ['tsc'] },
    { ...report, diagnostics: [{ ...diagnostic, line: 0 }] },
    { ...report, diagnostics: [{ ...diagnostic, severity: 'info' }] },
    { ...report, diagnostics: Array(61).fill(diagnostic) }]) assert.throws(() => parseLspReport(bad));
});

test('compiler reports accept Python tools and filtered results', () => {
  for (const source of ['ruff', 'pyright']) {
    const python = { ...report, toolsRun: [source], toolsSkipped: [], diagnostics: [{ ...diagnostic, file: 'src/main.py', source }] };
    assert.deepEqual(parseLspReport(python), python);
  }
  assert.deepEqual(parseLspReport({ ...report, toolsRun: [], toolsSkipped: ['rustc', 'tsc', 'python'],
    errorCount: 0, diagnostics: [] }).toolsSkipped, ['rustc', 'tsc', 'python']);
  assert.equal(parseLspReport({ ...report, errorCount: 0, diagnostics: [] }).ok, false);
});

test('language server queries use human-readable positions, hover and empty results', () => {
  const range = { start: { line: 2, character: 0 } };
  assert.deepEqual(formatLspQuery({ result: [{ targetUri: 'file:///a.rs', targetSelectionRange: range }] }), ['file:///a.rs · Line 3, column 1']);
  assert.deepEqual(formatLspQuery({ result: { diagnostics: [{ message: 'missing', range }] } }), ['Line 3, column 1 · missing']);
  assert.deepEqual(formatLspQuery({ result: { contents: { value: 'struct A' } } }), ['struct A']);
  assert.deepEqual(formatLspQuery({ result: null }), []);
  assert.throws(() => formatLspQuery({}));
});

test('language server locations stay inside the selected repository', () => {
  const range = { start: { line: 4, character: 2 } };
  assert.deepEqual(lspLocations({ result: [
    { uri: 'file:///repo/src/a.ts', range },
    { uri: 'file:///repo/../secret', range },
    { uri: 'file:///other/a.ts', range }
  ] }, '/repo'), [{ path: '/repo/src/a.ts', line: 5, column: 3 }]);
});
