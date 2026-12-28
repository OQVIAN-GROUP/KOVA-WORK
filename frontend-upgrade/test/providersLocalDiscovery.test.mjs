import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  fetchLocalDiscoveredModels,
  parseLocalDiscoveredModel,
  parseLocalDiscoveryResponse,
  localProviderLabel,
  localDiscoveryStatus,
} from '../src/providersLocalDiscovery.ts';

test('parseLocalDiscoveredModel validates a single row', () => {
  const raw = { providerId: 'ollama-local', id: 'llama3.2', label: 'Llama 3.2', baseUrl: 'http://127.0.0.1:11434/v1' };
  const result = parseLocalDiscoveredModel(raw);
  assert.strictEqual(result?.providerId, 'ollama-local');
  assert.strictEqual(result?.id, 'llama3.2');
  assert.strictEqual(result?.label, 'Llama 3.2');
  assert.strictEqual(result?.baseUrl, 'http://127.0.0.1:11434/v1');
});

test('parseLocalDiscoveredModel returns null for missing fields', () => {
  assert.strictEqual(parseLocalDiscoveredModel(null), null);
  assert.strictEqual(parseLocalDiscoveredModel(undefined), null);
  assert.strictEqual(parseLocalDiscoveredModel({}), null);
  assert.strictEqual(parseLocalDiscoveredModel({ providerId: 'x' }), null);
  assert.strictEqual(parseLocalDiscoveredModel({ id: 'y' }), null);
});

test('parseLocalDiscoveryResponse parses and deduplicates', () => {
  const raw = [
    { providerId: 'ollama-local', id: 'llama3.2', label: 'Llama 3.2', baseUrl: 'http://127.0.0.1:11434/v1' },
    { providerId: 'ollama-local', id: 'llama3.2', label: 'Llama 3.2', baseUrl: 'http://127.0.0.1:11434/v1' },
    { providerId: 'lmstudio-local', id: 'code-llama', label: 'CodeLlama', baseUrl: 'http://127.0.0.1:1234/v1' },
    { providerId: 'ollama-local', id: 'mistral', label: 'Mistral', baseUrl: 'http://127.0.0.1:11434/v1' },
  ];
  const result = parseLocalDiscoveryResponse(raw);
  assert.strictEqual(result.length, 3);
});

test('fetchLocalDiscoveredModels returns empty when not Tauri', async () => {
  const originalIsTauri = global.isTauri;
  global.isTauri = () => false;
  try {
    const result = await fetchLocalDiscoveredModels();
    assert.strictEqual(result.length, 0);
  } finally {
    global.isTauri = originalIsTauri;
  }
});

test('localProviderLabel maps known providers', () => {
  assert.strictEqual(localProviderLabel('ollama-local'), 'Ollama (Local)');
  assert.strictEqual(localProviderLabel('lmstudio-local'), 'LM Studio (Local)');
  assert.strictEqual(localProviderLabel('unknown'), 'unknown');
});

test('providers panel loads saved providers and local discovery on mount', () => {
  const src = readFileSync(
    new URL('../src/screens/settings/SettingsProvidersPanel.tsx', import.meta.url),
    'utf8',
  );
  assert.match(src, /const loadLocalDiscovery = useCallback/);
  assert.match(src, /if \(!available\) return;\s+void loadProviders\(\);\s+void loadLocalDiscovery\(\);/);
});

test('localDiscoveryStatus summarizes correctly', () => {
  assert.deepEqual(localDiscoveryStatus([]), { count: 0, providers: [], status: 'offline' });
  assert.deepEqual(localDiscoveryStatus([{ providerId: 'ollama-local', id: 'm', label: 'Ollama', baseUrl: '' }]), {
    count: 1,
    providers: ['Ollama (Local)'],
    status: 'running',
  });
});
