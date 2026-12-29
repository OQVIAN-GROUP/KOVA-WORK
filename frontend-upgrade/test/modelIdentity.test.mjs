import test from 'node:test';
import assert from 'node:assert/strict';
import { groupPickerModels, modelAuthMode, modelLogoName, modelGroupLabel, recentPickerKeys, rememberPickerKey } from '../src/modelIdentity.ts';

test('models are grouped by their provider in each access section', () => {
  assert.equal(modelGroupLabel('codex-sub', 'Codex (Subscription)', 'Subscriptions'), 'ChatGPT / Codex');
  assert.equal(modelGroupLabel('codex-sub::gpt-5', 'GPT-5', 'Subscriptions'), 'ChatGPT / Codex');
  assert.equal(modelGroupLabel('opencode-sub::opencode/big-pickle', 'big-pickle', 'OpenCode CLI (free chat)'), 'OpenCode CLI (free chat)');
  assert.equal(modelGroupLabel('groq-api::llama', 'Llama', 'Groq'), 'Groq');
});

test('subscription selection follows the execution provider, including CLI catalogs', () => {
  assert.equal(modelAuthMode('claude-sub'), 'subscription');
  assert.equal(modelAuthMode('opencode-sub::opencode/big-pickle', 'Subscriptions'), 'api');
  assert.equal(modelAuthMode('opencode-sub::opencode/deepseek-v4.1-flash-free'), 'api');
  assert.equal(modelAuthMode('opencode-sub::opencode/model'), 'subscription');
  assert.equal(modelAuthMode('openrouter-api::anthropic/claude-sonnet'), 'api');
  assert.equal(modelAuthMode('groq-api::llama-3.3'), 'api');
  assert.equal(modelAuthMode('legacy-cli', 'Subscriptions'), 'subscription');
  assert.equal(modelAuthMode('custom-sub', 'Configured routes', 'direct'), 'api');
});

test('model logos fall back to the provider and unknown providers remain unbranded', () => {
  assert.equal(modelLogoName('openrouter-api::anthropic/claude-sonnet', 'Claude Sonnet'), 'claude');
  assert.equal(modelLogoName('groq-api::llama-3', 'Llama 3'), 'groq');
  assert.equal(modelLogoName('custom-api::unknown', 'Unknown'), undefined);
});

test('picker unifies live and fallback rows and searches only the selected access method', () => {
  const live = { key: 'codex-sub::gpt-5', name: 'GPT-5', group: 'Codex / ChatGPT (Subscription)' };
  const cli = { key: 'codex-sub', name: 'Codex (Subscription)', group: 'Subscriptions' };
  const free = { key: 'opencode-sub::opencode/big-pickle', name: 'Big Pickle', group: 'OpenCode CLI', free: true };
  const paid = { key: 'opencode-sub::opencode-go/kimi-k3', name: 'Kimi K3', group: 'OpenCode CLI' };
  const gateway = { key: 'openrouter-api::openai/gpt-4.1', name: 'GPT-4.1', group: 'OpenRouter API' };
  const fallback = { key: 'openrouter-api::deepseek/deepseek-chat', name: 'DeepSeek V3', group: 'OpenRouter' };
  const models = [live, cli, free, paid, gateway, fallback];

  const [codex, opencode] = groupPickerModels(models, 'subscription', '');
  assert.deepEqual(codex.models, [live, cli]);
  assert.deepEqual(opencode.models, [paid]);
  assert.deepEqual(groupPickerModels(models, 'api', '  FREE  ').map(group => [group.label, group.models]), [
    ['OpenCode CLI (free chat)', [free]],
  ]);
  assert.deepEqual(groupPickerModels(models, 'subscription', 'free'), []);
  assert.deepEqual(groupPickerModels(models, 'api', 'openrouter api')[0].models, [gateway, fallback]);
  assert.deepEqual(groupPickerModels(models, 'api', 'gpt')[0].models, [gateway]);
});

test('recent choices retain four models per access method across catalog refreshes', () => {
  const models = [
    ...Array.from({ length: 5 }, (_, i) => ({ key: `codex-sub::${i}` })),
    ...Array.from({ length: 5 }, (_, i) => ({ key: `openai-api::${i}` })),
    { key: 'custom', group: 'Subscriptions' },
  ];
  const keys = models.slice(0, 10).map(model => model.key).reduce(
    (recent, key) => rememberPickerKey(key, recent, models), [],
  );
  assert.deepEqual(recentPickerKeys(keys, models, 'subscription'), [
    'codex-sub::4', 'codex-sub::3', 'codex-sub::2', 'codex-sub::1',
  ]);
  assert.deepEqual(recentPickerKeys(keys, models, 'api'), [
    'openai-api::4', 'openai-api::3', 'openai-api::2', 'openai-api::1',
  ]);
  assert.equal(rememberPickerKey('custom', keys, models).length, 8);
  assert.equal(recentPickerKeys(keys, [], 'subscription').length, 4);
});
