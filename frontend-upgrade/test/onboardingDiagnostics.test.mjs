import test from 'node:test';
import assert from 'node:assert/strict';
import { firstReadyModel } from '../src/firstModel.ts';
import { parseDaemonDashboard } from '../src/daemonDashboard.ts';

test('first model requires an enabled, configured provider and a successful live catalog', () => {
  const catalog = {
    models: [{ providerId: 'local', id: 'offline', name: 'Offline', providerLabel: 'Local' },
      { providerId: 'api', id: 'live', name: 'Live', providerLabel: 'API' }],
    statuses: [{ providerId: 'local', ok: false, modelCount: 0 }, { providerId: 'api', ok: true, modelCount: 1 }],
  };
  const providers = [{ id: 'local', enabled: true, authMethod: 'local' }, { id: 'api', enabled: true, ready: true }];
  assert.equal(firstReadyModel(catalog, providers)?.key, 'api::live');
  assert.equal(firstReadyModel(catalog, providers.map(p => ({ ...p, enabled: false }))), null);
  assert.equal(firstReadyModel(catalog, [{ id: 'claude-sub', enabled: true, ready: true, cliInstalled: true, label: 'Claude' }])?.key, 'claude-sub');
  assert.equal(firstReadyModel(catalog, [{ id: 'claude-sub', enabled: true, ready: false, cliInstalled: true }]), null);
});

test('daemon metrics accept zero usage and reject malformed or negative counts', () => {
  const data = { metrics: { ok: true, activeRuns: 0, totalRuns: 1 }, runs: { ok: true, runs: [
    { runId: 'r1', status: 'done', done: true, usage: { inputTokens: 0, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 } },
  ] } };
  assert.equal(parseDaemonDashboard(data)?.runs[0].usage.outputTokens, 2);
  assert.equal(parseDaemonDashboard({ ...data, metrics: { ...data.metrics, activeRuns: -1 } }), null);
  assert.equal(parseDaemonDashboard({ ...data, runs: { ok: true, runs: [{}] } }), null);
});
