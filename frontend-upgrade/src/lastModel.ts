import { safeGetItem, safeSetItem, type SafeStorage } from './storage.ts';

export const LAST_MODEL_STORAGE_KEY = 'kova-last-model';
export const RECENT_MODELS_STORAGE_KEY = 'kova-recent-models';

export const CLI_PROVIDER_IDS = ['claude-sub', 'codex-sub', 'gemini-sub', 'opencode-sub'] as const;
export type CliProviderId = (typeof CLI_PROVIDER_IDS)[number];

export function isOpenCodeFreeModel(provider: string, model: string): boolean {
  return provider === 'opencode-sub' && /^opencode\/(?:big-pickle|[a-zA-Z0-9._:+-]+-free)$/.test(model);
}

export interface LastModelSelection {
  modelKey: string;
  name: string;
  label: string;
  group?: string;
  engineProviderId: string;
  engineModel: string;
  cliProviderId?: CliProviderId;
}

export const DEFAULT_LAST_MODEL: LastModelSelection = {
  modelKey: 'openrouter-api::anthropic/claude-sonnet-4',
  name: 'Claude Sonnet 4',
  label: 'OpenRouter API · Claude Sonnet 4',
  group: 'OpenRouter',
  engineProviderId: 'openrouter-api',
  engineModel: 'anthropic/claude-sonnet-4',
  cliProviderId: 'claude-sub',
};

export const UNCONFIGURED_MODEL: LastModelSelection = {
  modelKey: '', name: 'Select a model', label: 'Select a model', engineProviderId: '', engineModel: '',
};

const MAX_KEY_LEN = 256;
const MAX_PROVIDER_LEN = 80;
const MAX_MODEL_LEN = 200;
const MAX_LABEL_LEN = 200;
const CTRL_CHARS = /[\u0000-\u001f\u007f]/;

function cleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CTRL_CHARS.test(trimmed)) return null;
  return trimmed;
}

export function isCliProviderId(raw: unknown): raw is CliProviderId {
  return typeof raw === 'string' && (CLI_PROVIDER_IDS as readonly string[]).includes(raw);
}

/** Splits a `providerId::modelId` key safely, rejecting empty or unsafe values. */
export function parseModelPair(modelKey: string): { providerId: string; modelId: string } | null {
  const key = cleanText(modelKey, MAX_KEY_LEN);
  if (!key) return null;
  const sep = key.indexOf('::');
  if (sep <= 0) return null;
  const providerId = cleanText(key.slice(0, sep), MAX_PROVIDER_LEN);
  const modelId = cleanText(key.slice(sep + 2), MAX_MODEL_LEN);
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function sanitizeLastModel(raw: unknown): LastModelSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const modelKey = cleanText(rec.modelKey, MAX_KEY_LEN);
  const name = cleanText(rec.name, MAX_LABEL_LEN);
  const label = cleanText(rec.label, MAX_LABEL_LEN);
  const engineProviderId = cleanText(rec.engineProviderId, MAX_PROVIDER_LEN);
  const engineModel = rec.engineModel === '' && isCliProviderId(modelKey) && rec.engineProviderId === modelKey
    ? '' : cleanText(rec.engineModel, MAX_MODEL_LEN);
  if (!modelKey || !name || !label || !engineProviderId || engineModel === null) return null;

  const group = cleanText(rec.group, MAX_LABEL_LEN) ?? undefined;
  const cliProviderId = isCliProviderId(rec.cliProviderId) ? rec.cliProviderId : undefined;

  return {
    modelKey,
    name,
    label,
    ...(group ? { group } : {}),
    engineProviderId,
    engineModel,
    ...(cliProviderId ? { cliProviderId } : {}),
  };
}

function deriveFromRecentKey(key: string): LastModelSelection | null {
  const pair = parseModelPair(key);
  if (pair) {
    const shortName = pair.modelId.split('/').filter(Boolean).pop() ?? pair.modelId;
    const name = cleanText(shortName, MAX_LABEL_LEN) ?? pair.modelId;
    return {
      modelKey: `${pair.providerId}::${pair.modelId}`,
      name,
      label: name,
      engineProviderId: pair.providerId,
      engineModel: pair.modelId,
      cliProviderId: DEFAULT_LAST_MODEL.cliProviderId,
    };
  }
  if (isCliProviderId(key)) {
    return {
      ...DEFAULT_LAST_MODEL,
      modelKey: key,
      name: key,
      label: key,
      cliProviderId: key,
    };
  }
  return null;
}

/**
 * Loads the last model used in chat across app restarts.
 * Falls back to the most recent key in `kova-recent-models` for existing installs.
 */
export function loadLastModel(storage?: SafeStorage | null): LastModelSelection | null {
  const raw = safeGetItem(LAST_MODEL_STORAGE_KEY, storage);
  if (raw) {
    try {
      const parsed = sanitizeLastModel(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      // Fall through to recent-models fallback on corrupt JSON.
    }
  }
  const recentRaw = safeGetItem(RECENT_MODELS_STORAGE_KEY, storage);
  if (recentRaw) {
    try {
      const arr = JSON.parse(recentRaw);
      if (Array.isArray(arr) && typeof arr[0] === 'string') {
        return deriveFromRecentKey(arr[0]);
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function saveLastModel(selection: LastModelSelection, storage?: SafeStorage | null): boolean {
  const clean = sanitizeLastModel(selection);
  if (!clean) return false;
  return safeSetItem(LAST_MODEL_STORAGE_KEY, JSON.stringify(clean), storage);
}

/** Builds a persisted selection record from a PromptBar model row. */
export function selectionFromPromptModel(
  model: { key: string; name: string; group?: string },
  fallback: LastModelSelection,
  providerLabel?: string,
): LastModelSelection | null {
  const key = cleanText(model.key, MAX_KEY_LEN);
  const name = cleanText(model.name, MAX_LABEL_LEN);
  if (!key || !name) return null;
  const group = cleanText(model.group, MAX_LABEL_LEN) ?? undefined;
  const pair = parseModelPair(key);
  if (pair) {
    const label = providerLabel ? `${providerLabel} · ${name}` : name;
    return {
      modelKey: `${pair.providerId}::${pair.modelId}`,
      name,
      label: cleanText(label, MAX_LABEL_LEN) ?? name,
      ...(group ? { group } : {}),
      engineProviderId: pair.providerId,
      engineModel: pair.modelId,
      ...(isCliProviderId(pair.providerId)
        ? { cliProviderId: pair.providerId }
        : fallback.cliProviderId ? { cliProviderId: fallback.cliProviderId } : {}),
    };
  }
  if (isCliProviderId(key)) {
    return {
      modelKey: key,
      name,
      label: name,
      ...(group ? { group } : {}),
      engineProviderId: key,
      engineModel: '',
      cliProviderId: key,
    };
  }
  return {
    ...fallback,
    modelKey: key,
    name,
    label: name,
    ...(group ? { group } : {}),
  };
}

export function modelEfforts(key: string): string[] {
  const [provider, model] = key.toLowerCase().split('::');
  if (provider === 'anthropic-api' && ['claude-sonnet-4-6', 'claude-opus-4-6'].includes(model)) {
    return ['Auto', 'Low', 'Medium', 'High', 'Max'];
  }
  if (provider === 'gemini-api' && ['gemini-2.5-pro', 'gemini-2.5-flash'].includes(model)) {
    return ['Auto', 'Low', 'Medium', 'High'];
  }
  if (provider !== 'openai-api') return [];
  if (['gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(model)) return ['Auto', 'Minimal', 'Low', 'Medium', 'High'];
  if (['o3', 'o4-mini', 'o1'].includes(model)) {
    return ['Auto', 'Low', 'Medium', 'High'];
  }
  return [];
}

export const KOVA_EFFORT_LEVELS = ['Low', 'Medium', 'High', 'Extra High', 'Max', 'Ultra'];

const EFFORT_GUIDANCE: Record<string, string> = {
  low: 'Answer directly with minimal deliberation. Check essential facts and keep the response concise.',
  medium: 'Use balanced deliberation. Check the main assumptions and verify the result when practical.',
  high: 'Reason carefully, consider alternatives, and verify important conclusions.',
  'extra high': 'Examine edge cases and alternative approaches thoroughly. Verify the result with relevant checks.',
  max: 'Use thorough reasoning and systematic verification. Investigate uncertainties and test important edge cases.',
  ultra: 'Use the most thorough reasoning appropriate to the task. Independently check assumptions, alternatives, and results.',
};

/** Prompt guidance is advisory and does not change provider reasoning settings. */
export function effortGuidance(effort?: string): string {
  const level = effort?.trim().toLowerCase() ?? '';
  return Object.hasOwn(EFFORT_GUIDANCE, level) ? `KOVA effort guidance (${level}): ${EFFORT_GUIDANCE[level]}` : '';
}

export function resolveModelEffort(key: string, effort?: string): { nativeEffort: string | null; guidance: string } {
  const native = modelEfforts(key).find(level => level.toLowerCase() === effort?.trim().toLowerCase());
  if (native) return { nativeEffort: native === 'Auto' ? null : native.toLowerCase(), guidance: '' };
  return { nativeEffort: null, guidance: effortGuidance(effort) };
}

/** Add guidance only to the transmitted prompt, leaving the user's text intact. */
export function withEffortGuidance(prompt: string, effort?: string): string {
  const guidance = effortGuidance(effort);
  return guidance ? `${guidance}\n\n${prompt}` : prompt;
}
