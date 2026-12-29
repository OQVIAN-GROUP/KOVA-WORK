import { isOpenCodeFreeModel } from './lastModel.ts';

export type ModelAuthMode = 'subscription' | 'api';

type PickerIdentity = { key: string; group?: string; execution?: string };

export function recentPickerKeys(keys: readonly string[], models: readonly PickerIdentity[], mode: ModelAuthMode) {
  return keys.filter(key => {
    const model = models.find(row => row.key === key);
    return modelAuthMode(key, model?.group, model?.execution) === mode;
  }).slice(0, 4);
}

export function rememberPickerKey(key: string, keys: readonly string[], models: readonly PickerIdentity[]) {
  const ordered = [key, ...keys.filter(item => item !== key)];
  const retained = new Set([
    ...recentPickerKeys(ordered, models, 'subscription'),
    ...recentPickerKeys(ordered, models, 'api'),
  ]);
  return ordered.filter(item => retained.has(item));
}

export function modelAuthMode(key: string, group?: string, execution?: string): ModelAuthMode {
  const [provider, model = ''] = key.toLowerCase().split('::');
  if (execution === 'direct' || isOpenCodeFreeModel(provider, model)) return 'api';
  return provider.endsWith('-sub') || group?.toLowerCase() === 'subscriptions' ? 'subscription' : 'api';
}

export function modelGroupLabel(key: string, name: string, group?: string): string {
  const [provider, model = ''] = key.split('::');
  if (isOpenCodeFreeModel(provider, model)) return 'OpenCode CLI (free chat)';
  const subscriptions: Record<string, string> = {
    'claude-sub': 'Claude', 'codex-sub': 'ChatGPT / Codex', 'gemini-sub': 'Gemini', 'opencode-sub': 'OpenCode CLI',
  };
  if (Object.hasOwn(subscriptions, provider)) return subscriptions[provider];
  if (group?.toLowerCase() === 'subscriptions') {
    return name.replace(/\s*\(Subscription\)\s*$/i, '') || group;
  }
  return group?.trim() || provider || 'Models';
}

export function groupPickerModels<T extends {
  key: string; name: string; group?: string; tag?: string; tier?: string; free?: boolean; execution?: string;
}>(models: readonly T[], mode: ModelAuthMode, query: string) {
  const search = query.trim().toLowerCase();
  const groups = new Map<string, { id: string; label: string; brand: string; models: T[] }>();
  for (const model of models) {
    if (modelAuthMode(model.key, model.group, model.execution) !== mode) continue;
    const label = modelGroupLabel(model.key, model.name, model.group);
    const brand = model.key.split('::')[0];
    const id = model.execution === 'direct' || (!model.key.includes('::') && modelAuthMode(brand) === 'api')
      ? `group:${label}` : `provider:${brand}`;
    let group = groups.get(id);
    if (!group) {
      group = { id, label, brand: model.execution === 'direct' ? '' : brand, models: [] };
      groups.set(id, group);
    }
    const execution = model.execution === 'direct' ? 'direct completion no tools' : model.execution === 'tools' ? 'coding tools' : '';
    const terms = [model.name, model.key, model.group, model.tag, model.tier, label, group.label, execution, model.free ? 'Free' : undefined];
    if (!search || terms.some(value => value?.toLowerCase().includes(search))) group.models.push(model);
  }
  return [...groups.values()].filter(group => group.models.length > 0);
}

export function modelLogoName(key: string, name: string, group?: string): string | undefined {
  const [provider, model = ''] = key.toLowerCase().split('::');
  const identify = (value: string): string | undefined => {
    if (/claude|anthropic/.test(value)) return 'claude';
    if (/gpt|codex|openai|chatgpt/.test(value)) return 'openai';
    if (/gemini|google/.test(value)) return 'gemini';
    if (/grok|xai|x.ai/.test(value)) return 'grok';
    if (/groq/.test(value)) return 'groq';
    if (/deepseek/.test(value)) return 'deepseek';
    if (/mistral|codestral/.test(value)) return 'mistral';
    if (/qwen/.test(value)) return 'qwen';
    if (/glm|zhipu/.test(value)) return 'zhipu';
    if (/kimi|moonshot/.test(value)) return 'kimi';
    if (/opencode/.test(value)) return 'opencode';
    if (/openrouter/.test(value)) return 'openrouter';
    return undefined;
  };
  return identify(model) ?? identify(name.toLowerCase()) ?? identify(provider) ?? identify((group ?? '').toLowerCase());
}
