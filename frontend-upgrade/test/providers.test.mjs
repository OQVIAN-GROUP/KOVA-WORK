import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PREVIEW_PROVIDERS,
  groupProviders,
  methodBadgeLabel,
  groupModelsByProvider,
  catalogStatusSummary,
  catalogIssueLines,
} from '../src/providersCatalog.ts';

test('provider catalog covers subscriptions, OAuth, API keys, and local endpoints', () => {
  const grouped = groupProviders(PREVIEW_PROVIDERS);
  assert.ok(grouped.subscriptions.some((p) => p.id === 'claude-sub'));
  assert.ok(grouped.subscriptions.some((p) => p.id === 'codex-sub'));
  assert.ok(grouped.subscriptions.some((p) => p.id === 'gemini-sub' && p.authMethod === 'oauth'));
  assert.ok(grouped.subscriptions.some((p) => p.id === 'opencode-sub'));
  assert.ok(grouped.apiKeys.some((p) => p.id === 'anthropic-api' && p.secretName === 'anthropic_api_key'));
  assert.ok(grouped.apiKeys.some((p) => p.id === 'openai-api' && p.secretName === 'openai_api_key'));
  assert.ok(grouped.apiKeys.some((p) => p.id === 'openrouter-api' && p.secretName === 'openrouter_api_key'));
  assert.ok(grouped.apiKeys.some((p) => p.id === 'opencode-zen' && p.secretName === 'opencode_api_key'));
  for (const id of [
    'chutes-api', 'groq-api', 'deepseek-api', 'mistral-api', 'xai-api', 'together-api',
    'fireworks-api', 'perplexity-api', 'cerebras-api', 'nvidia-api',
    'github-models', 'dashscope-api', 'moonshot-api', 'tokenharbor-api', 'kilocode-api',
  ]) {
    assert.ok(grouped.apiKeys.some((p) => p.id === id), `missing built-in provider ${id}`);
  }
  assert.ok(grouped.local.some((p) => p.id === 'ollama-local'));
  assert.ok(grouped.local.some((p) => p.id === 'lmstudio-local'));
});

test('methodBadgeLabel labels every supported login method clearly', () => {
  assert.equal(methodBadgeLabel('subscription'), 'Subscription CLI');
  assert.equal(methodBadgeLabel('oauth'), 'OAuth CLI');
  assert.equal(methodBadgeLabel('api_key'), 'API key (Vault)');
  assert.equal(methodBadgeLabel('local'), 'Local (No key)');
});

test('model catalog groups models by provider and keeps provider identity', () => {
  const groups = groupModelsByProvider([
    { providerId: 'groq-api', providerLabel: 'Groq', id: 'llama', name: 'Llama', free: false },
    { providerId: 'chutes-api', providerLabel: 'Chutes AI', id: 'deepseek', name: 'DeepSeek', free: true },
    { providerId: 'groq-api', providerLabel: 'Groq', id: 'mixtral', name: 'Mixtral', free: false },
  ]);
  assert.deepEqual(groups.map((g) => g.providerId), ['groq-api', 'chutes-api']);
  assert.equal(groups[0].providerLabel, 'Groq');
  assert.deepEqual(groups[0].models.map((m) => m.id), ['llama', 'mixtral']);
  assert.equal(groups[1].models[0].free, true);
});

test('catalog status reports partial failures and truncation instead of claiming completeness', () => {
  const complete = {
    models: [],
    statuses: [
      { providerId: 'groq-api', providerLabel: 'Groq', ok: true, modelCount: 12, error: null, truncated: false },
    ],
    incomplete: false,
  };
  assert.equal(catalogStatusSummary(complete), '');
  assert.deepEqual(catalogIssueLines(complete), []);

  const partial = {
    models: [],
    statuses: [
      { providerId: 'groq-api', providerLabel: 'Groq', ok: true, modelCount: 1000, error: null, truncated: true },
      { providerId: 'xai-api', providerLabel: 'xAI (Grok)', ok: false, modelCount: 0, error: 'HTTP model list failed (401 Unauthorized)', truncated: false },
    ],
    incomplete: true,
  };
  const lines = catalogIssueLines(partial);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Groq.*capped at 1000/);
  assert.match(lines[1], /xAI.*401 Unauthorized/);
  const summary = catalogStatusSummary(partial);
  assert.match(summary, /partial/i);
  assert.match(summary, /not the complete catalog/i);
  assert.match(summary, /Groq/);
  assert.match(summary, /xAI \(Grok\)/);
});
