import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAppInfo, summarizeDaemonMetrics } from '../src/appInfoDiagnostics.ts';

test('parseAppInfo handles standard fields and missing input', () => {
  assert.deepEqual(parseAppInfo({ name: 'KOVA', version: '0.9.8', os: 'linux', arch: 'x86_64' }), {
    name: 'KOVA',
    version: '0.9.8',
    os: 'linux',
    arch: 'x86_64',
  });
  assert.equal(parseAppInfo(null), null);
});

test('summarizeDaemonMetrics extracts running, runs, and metric counters', () => {
  assert.deepEqual(
    summarizeDaemonMetrics({ running: true, runs: [{ id: '1' }, { id: '2' }], metrics: { requests_total: 42, errors_total: 1 } }),
    { running: true, runsCount: 2, requestsTotal: 42, errorsTotal: 1 },
  );
  assert.deepEqual(summarizeDaemonMetrics(undefined), { running: false, runsCount: 0, requestsTotal: 0, errorsTotal: 0 });
});
