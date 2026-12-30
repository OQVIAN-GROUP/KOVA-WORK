import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  containsSecretMarker,
  defaultAppSettings,
  diffSettingsPatch,
  filterSettingsSections,
  formatBytes,
  formatEnvLines,
  formatFallbackProvidersInput,
  formatSettingsHash,
  normalizeAppSettings,
  parseEnvLines,
  parseFallbackProvidersInput,
  parseSettingsMeta,
  parseSettingsSectionFromHash,
  readBrowserSettings,
  readReadingPreferences,
  resetSettingsSection,
  resolveTheme,
  validateAppSettings,
} from '../src/settingsLogic.ts';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = join(here, '..');

test('default settings are valid and produce an empty diff', () => {
  const defaults = defaultAppSettings();
  assert.deepEqual(validateAppSettings(defaults), {});
  assert.deepEqual(diffSettingsPatch(defaults, defaults), { patch: {}, count: 0 });
});

test('floating agent is hidden by default until the user opts in', () => {
  const defaults = defaultAppSettings();
  assert.equal(defaults.showFloatingAgent, false);
  assert.equal(readBrowserSettings().showFloatingAgent, false);
  assert.equal(normalizeAppSettings({}).showFloatingAgent, false);
  assert.equal(normalizeAppSettings({ showFloatingAgent: true }).showFloatingAgent, true);
  assert.equal(resetSettingsSection(defaultAppSettings(), 'all').showFloatingAgent, false);

  const main = readFileSync(join(frontendRoot, 'src/main.tsx'), 'utf8');
  const settings = readFileSync(join(frontendRoot, 'src/screens/Settings.tsx'), 'utf8');
  const composer = readFileSync(join(frontendRoot, 'src/HomeComposer.tsx'), 'utf8');
  assert.match(main, /useState\(\(\) => readBrowserSettings\(\)\.showFloatingAgent\)/);
  assert.match(main, /\{botEnabled && <FloatingAgent/);
  assert.match(settings, /floatingAssistant/);
  assert.match(settings, /onBotEnabledChange\(next\.showFloatingAgent\)/);
  assert.match(composer, /'\/hidebot'/);
});

test('normalizeAppSettings clamps bounds and rejects malformed values', () => {
  const normalized = normalizeAppSettings({
    theme: 'invalid',
    reducedMotion: 'yes',
    defaultRelaySender: '  Ahnaf  ',
    defaultWorkspaceId: '../escape',
    harness: { maxTurns: 999, maxMinutes: 0, maxCostUsd: 12.349, autoVerify: false },
    notifications: { enabled: true, sound: true, minSeverity: 'loud' },
    privacy: { redactHostPaths: false, storeUsageMetadataOnly: 'nope' },
  });
  assert.equal(normalized.theme, 'system');
  assert.equal(normalized.reducedMotion, false);
  assert.equal(normalized.defaultRelaySender, 'Ahnaf');
  assert.equal(normalized.defaultWorkspaceId, null);
  assert.equal(normalized.harness.maxTurns, 999);
  assert.equal(normalized.harness.maxMinutes, 1);
  assert.equal(normalized.harness.maxCostUsd, 12.35);
  assert.equal(normalized.harness.autoVerify, false);
  assert.equal(normalized.notifications.minSeverity, 'warn');
  assert.equal(normalized.notifications.sound, true);
  assert.equal(normalized.privacy.redactHostPaths, false);
  assert.equal(normalized.privacy.storeUsageMetadataOnly, true);
});

test('validateAppSettings catches bounds and secret markers', () => {
  const draft = defaultAppSettings();
  draft.defaultRelaySender = 'sk-proj-secret-token';
  draft.defaultWorkspaceId = 'bad/id';
  draft.harness.maxTurns = 0;
  draft.harness.maxMinutes = 10_081;
  draft.harness.maxCostUsd = -1;

  const errors = validateAppSettings(draft);
  assert.match(errors.defaultRelaySender ?? '', /Vault/);
  assert.ok(errors.defaultWorkspaceId);
  assert.ok(errors['harness.maxTurns']);
  assert.ok(errors['harness.maxMinutes']);
  assert.ok(errors['harness.maxCostUsd']);
  assert.equal(containsSecretMarker('ghp_12345'), true);
  assert.equal(containsSecretMarker('SK-proj-12345'), true);
  assert.equal(containsSecretMarker('sk\u200b-proj-12345'), true);
  assert.equal(containsSecretMarker('bearer mytoken'), true);
  assert.equal(containsSecretMarker('github_pat_abc'), true);
  assert.equal(containsSecretMarker('task-runner'), false);
  assert.equal(containsSecretMarker('desk-lead'), false);
  assert.equal(containsSecretMarker('Ahnaf'), false);

  draft.defaultRelaySender = 'name\u0085control';
  assert.ok(validateAppSettings(draft).defaultRelaySender);
  draft.defaultRelaySender = 'name\u202espoof';
  assert.ok(validateAppSettings(draft).defaultRelaySender);
});

test('diffSettingsPatch emits minimal nested patches', () => {
  const saved = defaultAppSettings();
  const draft = defaultAppSettings();
  draft.theme = 'dark';
  draft.harness.maxTurns = 64;
  draft.privacy.redactHostPaths = false;

  const diff = diffSettingsPatch(saved, draft);
  assert.equal(diff.count, 3);
  assert.deepEqual(diff.patch, {
    theme: 'dark',
    harness: { maxTurns: 64 },
    privacy: { redactHostPaths: false },
  });
});

test('resetSettingsSection restores one section without altering others', () => {
  const current = defaultAppSettings();
  current.theme = 'dark';
  current.showFloatingAgent = false;
  current.harness.maxTurns = 12;
  current.notifications.sound = true;

  const afterHarness = resetSettingsSection(current, 'harness');
  assert.equal(afterHarness.harness.maxTurns, 40);
  assert.equal(afterHarness.theme, 'dark');
  assert.equal(afterHarness.showFloatingAgent, false);
  assert.equal(afterHarness.notifications.sound, true);

  const afterAll = resetSettingsSection(current, 'all');
  assert.deepEqual(afterAll, defaultAppSettings());
});

test('hash parsing, theme resolution, byte formatting, and meta parsing work cleanly', () => {
  assert.equal(parseSettingsSectionFromHash('#settings=appearance'), 'appearance');
  assert.equal(parseSettingsSectionFromHash('#settings=security'), 'vault');
  assert.equal(parseSettingsSectionFromHash('#settings=models'), 'models');
  assert.equal(parseSettingsSectionFromHash('#settings=unknown'), 'general');
  assert.equal(parseSettingsSectionFromHash('#other'), null);
  assert.equal(formatSettingsHash('services'), '#settings=services');
  assert.equal(SETTINGS_GROUPS.length, 5);
  assert.equal(SETTINGS_SECTIONS.length, 19);
  assert.equal(parseSettingsSectionFromHash('#settings=performance'), 'performance');
  assert.equal(parseSettingsSectionFromHash('#settings=updates'), 'updates');
  assert.ok(filterSettingsSections('updater').some((s) => s.id === 'updates'));
  assert.ok(filterSettingsSections('release notes').some((s) => s.id === 'updates'));
  assert.equal(parseSettingsSectionFromHash('#settings=budgets'), 'general');
  assert.equal(filterSettingsSections('Agent runs').length, 0);
  assert.equal(parseSettingsSectionFromHash('#settings=capabilities'), 'capabilities');
  assert.ok(filterSettingsSections('always').some((s) => s.id === 'capabilities'));
  assert.equal(parseSettingsSectionFromHash('#settings=extensions'), 'extensions');
  assert.ok(filterSettingsSections('smtp').some((s) => s.id === 'integrations'));
  assert.ok(filterSettingsSections('mcp').some((s) => s.id === 'extensions'));
  assert.ok(filterSettingsSections('router').some((s) => s.id === 'models'));
  assert.ok(filterSettingsSections('ox-ctx').some((s) => s.id === 'cache'));
  assert.equal(filterSettingsSections('zzzz-no-match').length, 0);

  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(parseSettingsMeta({ configPath: '/x/config.json', appVersion: '0.8.15', exists: true, sizeBytes: 120 })?.sizeBytes, 120);
  assert.equal(parseSettingsMeta({}), null);
});

test('settings-page.css preserves Hallmark floor (no literal colors, no transition all, no tracked caps)', () => {
  const css = readFileSync(join(frontendRoot, 'src/screens/settings-page.css'), 'utf8');
  assert.match(css, /^\/\* Hallmark · shape: app screen/);
  assert.doesNotMatch(css, /transition\s*:\s*all\b/);
  assert.doesNotMatch(css, /text-transform\s*:\s*uppercase\b/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\(/);
  assert.doesNotMatch(css, /font-family\s*:\s*["']/);
  assert.match(css, /\.sp-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(css, /text-wrap:\s*balance/);
});

test('new engine parity settings normalize, validate, diff, and reset cleanly', () => {
  const defaults = defaultAppSettings();
  assert.equal(defaults.defaultPermissionMode, 'bypass');
  assert.equal(defaults.commandTimeoutSecs, 120);
  assert.equal(defaults.inlineOutputCapBytes, 30_720);
  assert.equal(defaults.auxiliaryModel, null);
  assert.deepEqual(defaults.fallbackProviders, []);
  assert.deepEqual(defaults.env, {});
  assert.deepEqual(defaults.customProviders, []);

  const parsedEnv = parseEnvLines('# comment\nNODE_ENV=development\nLOG_LEVEL=info\n');
  assert.equal(parsedEnv.error, undefined);
  assert.deepEqual(parsedEnv.env, { NODE_ENV: 'development', LOG_LEVEL: 'info' });
  assert.equal(formatEnvLines(parsedEnv.env), 'LOG_LEVEL=info\nNODE_ENV=development');
  assert.match(parseEnvLines('LD_PRELOAD=/tmp/evil.so').error ?? '', /blocked/);
  assert.match(parseEnvLines('TOKEN=sk-proj-secret123').error ?? '', /secret/i);

  assert.deepEqual(
    parseFallbackProvidersInput('openrouter-api, gemini-api:gemini-2.5-flash, openrouter-api'),
    ['openrouter-api', 'gemini-api:gemini-2.5-flash'],
  );
  assert.equal(
    formatFallbackProvidersInput(['openrouter-api', 'gemini-api:gemini-2.5-flash']),
    'openrouter-api, gemini-api:gemini-2.5-flash',
  );

  const normalized = normalizeAppSettings({
    defaultPermissionMode: 'invalid',
    commandTimeoutSecs: 1,
    inlineOutputCapBytes: 99_999_999,
    auxiliaryModel: '  gpt-4o-mini  ',
    fallbackProviders: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
    customProviders: [{ id: 'litellm', baseUrl: 'https://proxy.example/v1', protocol: 'openai' }],
  });
  assert.equal(normalized.defaultPermissionMode, 'bypass');
  assert.equal(normalized.commandTimeoutSecs, 5);
  assert.equal(normalized.inlineOutputCapBytes, 1_048_576);
  assert.equal(normalized.auxiliaryModel, 'gpt-4o-mini');
  assert.equal(normalized.fallbackProviders.length, 8);
  assert.equal(normalized.customProviders.length, 1);

  const bad = defaultAppSettings();
  bad.fallbackProviders = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  bad.env = { LD_PRELOAD: '/x.so' };
  bad.customProviders = [{
    id: 'bad',
    label: 'bad',
    baseUrl: 'https://proxy.example/v1',
    protocol: 'openai',
    vaultKeyRef: 'sk-proj-leaked',
    defaultModel: null,
    models: [],
    headers: {},
  }];
  const errs = validateAppSettings(bad);
  assert.ok(errs.fallbackProviders);
  assert.ok(errs.env);
  assert.ok(errs.customProviders);

  const draft = defaultAppSettings();
  draft.defaultPermissionMode = 'ask';
  draft.commandTimeoutSecs = 180;
  draft.env = { NODE_ENV: 'test' };
  const diff = diffSettingsPatch(defaults, draft);
  assert.equal(diff.count, 3);
  assert.deepEqual(diff.patch, {
    defaultPermissionMode: 'ask',
    commandTimeoutSecs: 180,
    env: { NODE_ENV: 'test' },
  });

  const resetGeneral = resetSettingsSection(draft, 'general');
  assert.equal(resetGeneral.defaultPermissionMode, 'bypass');
  assert.equal(resetGeneral.commandTimeoutSecs, 180);
  const resetHarness = resetSettingsSection(resetGeneral, 'harness');
  assert.equal(resetHarness.commandTimeoutSecs, 120);
  assert.deepEqual(resetHarness.env, {});
});

test('reading preferences ignore unsupported stored values', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = { 'kova-density': 'compact', 'kova-chat-size': 'large', 'kova-chat-spacing': 'relaxed' };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => values[key] } });
  try {
    assert.deepEqual(readReadingPreferences(), { size: 'large', spacing: 'relaxed', density: 'compact' });
    values['kova-density'] = 'invalid';
    values['kova-chat-size'] = 'unknown';
    values['kova-chat-spacing'] = 'small';
    assert.deepEqual(readReadingPreferences(), { size: 'default', spacing: 'default', density: 'default' });
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});
