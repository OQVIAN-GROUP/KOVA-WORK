import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchProviderModels, filterCatalog, groupModelsByProvider } from '../src/providersCatalog.ts';

function mockInvoke(success, models) {
  return async () => {
    if (success) {
      return models || [{ providerId: 'openai-api', providerLabel: 'OpenAI', id: 'gpt-4', name: 'GPT-4', free: false }];
    }
    throw new Error('Mock invoke failure');
  };
}

test('fetchProviderModels succeeds and returns models', async () => {
  const mock = mockInvoke(true, [
    { providerId: 'openai-api', providerLabel: 'OpenAI', id: 'gpt-4', name: 'GPT-4', free: false },
    { providerId: 'anthropic-api', providerLabel: 'Anthropic', id: 'claude-3', name: 'Claude 3', free: false },
  ]);
  const result = await fetchProviderModels(mock);
  assert.strictEqual(result.models.length, 2);
  assert.strictEqual(result.error, '');
  assert.strictEqual(result.notice, 'Loaded 2 models from providers');
  assert.strictEqual(result.models[0].name, 'GPT-4');
  assert.strictEqual(result.models[1].free, false);
});

test('fetchProviderModels with no models returns empty result', async () => {
  const mock = mockInvoke(true, []);
  const result = await fetchProviderModels(mock);
  assert.strictEqual(result.models.length, 0);
  assert.strictEqual(result.error, '');
  assert.strictEqual(result.notice, '');
});

test('fetchProviderModels on failure returns error', async () => {
  const mock = mockInvoke(false);
  const result = await fetchProviderModels(mock);
  assert.strictEqual(result.models.length, 0);
  assert.strictEqual(result.error, 'Mock invoke failure');
  assert.strictEqual(result.notice, '');
});

test('fetchProviderModels with non-array invoke result returns empty', async () => {
  const mock = async () => ({ not: 'an array' });
  const result = await fetchProviderModels(mock);
  assert.strictEqual(result.models.length, 0);
  assert.strictEqual(result.error, '');
  assert.strictEqual(result.notice, '');
});

test('groupModelsByProvider groups models correctly', () => {
  const models = [
    { providerId: 'openai-api', providerLabel: 'OpenAI', id: 'gpt-4', name: 'GPT-4', free: false },
    { providerId: 'openai-api', providerLabel: 'OpenAI', id: 'gpt-4-32k', name: 'GPT-4-32k', free: false },
    { providerId: 'anthropic-api', providerLabel: 'Anthropic', id: 'claude-3', name: 'Claude 3', free: false },
  ];
  const groups = groupModelsByProvider(models);
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0].providerId, 'openai-api');
  assert.strictEqual(groups[0].models.length, 2);
  assert.strictEqual(groups[1].providerId, 'anthropic-api');
  assert.strictEqual(groups[1].models.length, 1);
});
test('catalog filters match live model names, free models and enabled providers', () => {
  const providers = [
    { id: 'a', label: 'Cloud', ready: true, enabled: false, authMethod: 'oauth' },
    { id: 'b', label: 'Laptop', ready: true, enabled: true, authMethod: 'local' },
  ];
  const models = providers.map(({ id, label }) => ({
    providerId: id, providerLabel: label, id, name: id === 'a' ? 'Orbit' : 'Local', free: id === 'a',
  }));
  assert.deepEqual(filterCatalog(providers, models, ' ORBIT ', 'Free'), { providers: [providers[0]], models: [models[0]] });
  assert.deepEqual(filterCatalog(providers, models, '', 'Connected'), { providers: [providers[1]], models: [models[1]] });
  assert.deepEqual(filterCatalog(providers, [], '', 'Subscription').providers, [providers[0]]);
});

test('single-provider refresh forwards only the requested provider ID', async () => {
  const result = await fetchProviderModels(async (command, args) => {
    assert.equal(command, 'providers_fetch_models');
    assert.deepEqual(args, { providerId: 'openai-api' });
    return [];
  }, 'openai-api');
  assert.equal(result.error, '');
});
