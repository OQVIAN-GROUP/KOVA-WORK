import test from 'node:test';
import assert from 'node:assert/strict';
import { modelAuthMode, modelLogoName, modelGroupLabel } from '../src/modelIdentity.ts';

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
});

test('model logos fall back to the provider and unknown providers remain unbranded', () => {
  assert.equal(modelLogoName('openrouter-api::anthropic/claude-sonnet', 'Claude Sonnet'), 'claude');
  assert.equal(modelLogoName('groq-api::llama-3', 'Llama 3'), 'groq');
  assert.equal(modelLogoName('custom-api::unknown', 'Unknown'), undefined);
});
