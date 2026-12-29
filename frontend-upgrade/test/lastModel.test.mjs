import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LAST_MODEL,
  isOpenCodeFreeModel,
  effortGuidance,
  KOVA_EFFORT_LEVELS,
  resolveModelEffort,
  withEffortGuidance,
  LAST_MODEL_STORAGE_KEY,
  RECENT_MODELS_STORAGE_KEY,
  loadLastModel,
  parseModelPair,
  sanitizeLastModel,
  saveLastModel,
  selectionFromPromptModel,
} from '../src/lastModel.ts';

test('effort uses native controls only for supported models and guides other routes', () => {
  const levels = ['Low', 'Medium', 'High', 'Extra High', 'Max', 'Ultra'];
  assert.deepEqual(KOVA_EFFORT_LEVELS, levels);
  for (const level of levels) {
    const resolved = resolveModelEffort('kilocode-api::z-ai/glm-5.3:free', level);
    assert.equal(resolved.nativeEffort, null);
    assert.match(resolved.guidance, /^KOVA effort guidance/);
    assert.equal(withEffortGuidance('Original prompt', level), `${resolved.guidance}\n\nOriginal prompt`);
  }
  assert.deepEqual(resolveModelEffort('openai-api::gpt-5', 'High'), { nativeEffort: 'high', guidance: '' });
  assert.deepEqual(resolveModelEffort('anthropic-api::claude-opus-4-6', 'Max'), { nativeEffort: 'max', guidance: '' });
  assert.equal(resolveModelEffort('openai-api::gpt-5', 'Ultra').nativeEffort, null);
  assert.equal(effortGuidance('unknown'), '');
  assert.equal(effortGuidance('__proto__'), '');
  assert.equal(withEffortGuidance('Original prompt'), 'Original prompt');
});

test('OpenCode free models route through the OpenCode CLI only', () => {
  assert.equal(isOpenCodeFreeModel('opencode-sub', 'opencode/big-pickle'), true);
  assert.equal(isOpenCodeFreeModel('opencode-sub', 'opencode/flint-v1.1-free'), true);
  assert.equal(isOpenCodeFreeModel('opencode-zen', 'opencode/flint-v1.1-free'), false);
  assert.equal(isOpenCodeFreeModel('opencode-sub', 'opencode/paid'), false);
});

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
    raw: map,
  };
}

test('saves and restores last selected engine model across restart', () => {
  const store = memoryStorage();
  const selection = selectionFromPromptModel(
    { key: 'kilocode-api::z-ai/glm-5.3:free', name: 'Z.ai: GLM 5.3 (free)', group: 'Kilo Code Gateway' },
    DEFAULT_LAST_MODEL,
    'Kilo Code Gateway',
  );
  assert.ok(selection);
  assert.equal(saveLastModel(selection, store), true);

  const loaded = loadLastModel(store);
  assert.deepEqual(loaded, {
    modelKey: 'kilocode-api::z-ai/glm-5.3:free',
    name: 'Z.ai: GLM 5.3 (free)',
    label: 'Kilo Code Gateway · Z.ai: GLM 5.3 (free)',
    group: 'Kilo Code Gateway',
    engineProviderId: 'kilocode-api',
    engineModel: 'z-ai/glm-5.3:free',
    cliProviderId: 'claude-sub',
  });
});

test('falls back to kova-recent-models[0] when kova-last-model is absent or corrupt', () => {
  const store = memoryStorage({
    [LAST_MODEL_STORAGE_KEY]: '{not json',
    [RECENT_MODELS_STORAGE_KEY]: JSON.stringify(['gemini-api::gemini-2.5-flash']),
  });
  const loaded = loadLastModel(store);
  assert.equal(loaded?.modelKey, 'gemini-api::gemini-2.5-flash');
  assert.equal(loaded?.engineProviderId, 'gemini-api');
  assert.equal(loaded?.engineModel, 'gemini-2.5-flash');
  assert.equal(loaded?.name, 'gemini-2.5-flash');
});

test('rejects unsafe, empty, or malformed model selections', () => {
  assert.equal(parseModelPair('no-separator'), null);
  assert.equal(parseModelPair('::missing-provider'), null);
  assert.equal(parseModelPair('missing-model::'), null);
  assert.equal(parseModelPair('bad\nprov::model'), null);
  assert.equal(sanitizeLastModel({ modelKey: 'a::b', name: 'B', label: 'B', engineProviderId: '', engineModel: 'b' }), null);

  const store = memoryStorage({
    [LAST_MODEL_STORAGE_KEY]: JSON.stringify({ modelKey: 123 }),
    [RECENT_MODELS_STORAGE_KEY]: JSON.stringify(['bad-key']),
  });
  assert.equal(loadLastModel(store), null);
});

test('preserves engine model when selecting a configured route or CLI provider', () => {
  const base = {
    modelKey: 'gemini-api::gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    label: 'Google Gemini · Gemini 2.5 Pro',
    group: 'Google Gemini',
    engineProviderId: 'gemini-api',
    engineModel: 'gemini-2.5-pro',
    cliProviderId: 'claude-sub',
  };
  const routeSel = selectionFromPromptModel({ key: 'route-fast', name: 'Fast Route', group: 'Configured routes' }, base);
  assert.equal(routeSel?.modelKey, 'route-fast');
  assert.equal(routeSel?.engineProviderId, 'gemini-api');
  assert.equal(routeSel?.engineModel, 'gemini-2.5-pro');

  const paired = selectionFromPromptModel({ key: 'codex-sub::gpt-5', name: 'GPT-5' }, base);
  assert.equal(paired?.cliProviderId, 'codex-sub');
  assert.equal(paired?.engineModel, 'gpt-5');

  const cliSel = selectionFromPromptModel({ key: 'codex-sub', name: 'Codex' }, base);
  assert.equal(cliSel?.cliProviderId, 'codex-sub');
  assert.equal(cliSel?.engineProviderId, 'codex-sub');
  assert.equal(cliSel?.engineModel, '');
});
