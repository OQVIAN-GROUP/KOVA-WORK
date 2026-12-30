export type ProviderAuthMethod = 'subscription' | 'api_key' | 'oauth' | 'local';

export interface ProviderStatus {
  id: string;
  label: string;
  authMethod: ProviderAuthMethod;
  baseUrl: string | null;
  cliBin: string | null;
  secretName: string | null;
  envVar: string | null;
  loginCommand: string | null;
  modelHint: string | null;
  enabled: boolean;
  custom: boolean;
  cliInstalled: boolean;
  vaultKeyPresent: boolean;
  envVarPresent: boolean;
  authFilePresent: boolean;
  ready: boolean;
  statusSummary: string;
}

export const PREVIEW_PROVIDERS: ProviderStatus[] = [
  {
    id: 'claude-sub',
    label: 'Claude (Subscription)',
    authMethod: 'subscription',
    baseUrl: null,
    cliBin: 'claude',
    secretName: null,
    envVar: 'ANTHROPIC_API_KEY',
    loginCommand: 'claude auth login',
    modelHint: 'claude-sonnet-4',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Check inside desktop app',
  },
  {
    id: 'codex-sub',
    label: 'Codex / ChatGPT (Subscription)',
    authMethod: 'subscription',
    baseUrl: null,
    cliBin: 'codex',
    secretName: null,
    envVar: 'OPENAI_API_KEY',
    loginCommand: 'codex login',
    modelHint: 'gpt-5',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Check inside desktop app',
  },
  {
    id: 'gemini-sub',
    label: 'Gemini CLI (OAuth)',
    authMethod: 'oauth',
    baseUrl: null,
    cliBin: 'gemini',
    secretName: null,
    envVar: 'GEMINI_API_KEY',
    loginCommand: 'gemini',
    modelHint: 'gemini-2.5-pro',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Check inside desktop app',
  },
  {
    id: 'opencode-sub',
    label: 'OpenCode (Subscription / Go)',
    authMethod: 'subscription',
    baseUrl: null,
    cliBin: 'opencode',
    secretName: null,
    envVar: null,
    loginCommand: 'opencode auth login',
    modelHint: 'opencode-go/kimi-k3',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Check inside desktop app',
  },
  {
    id: 'anthropic-api',
    label: 'Anthropic API',
    authMethod: 'api_key',
    baseUrl: 'https://api.anthropic.com',
    cliBin: null,
    secretName: 'anthropic_api_key',
    envVar: 'ANTHROPIC_API_KEY',
    loginCommand: null,
    modelHint: 'claude-sonnet-4',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'openai-api',
    label: 'OpenAI API',
    authMethod: 'api_key',
    baseUrl: 'https://api.openai.com/v1',
    cliBin: null,
    secretName: 'openai_api_key',
    envVar: 'OPENAI_API_KEY',
    loginCommand: null,
    modelHint: 'gpt-4.1',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'gemini-api',
    label: 'Google Gemini API',
    authMethod: 'api_key',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    cliBin: null,
    secretName: 'gemini_api_key',
    envVar: 'GEMINI_API_KEY',
    loginCommand: null,
    modelHint: 'gemini-3.5-flash-lite',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'openrouter-api',
    label: 'OpenRouter API',
    authMethod: 'api_key',
    baseUrl: 'https://openrouter.ai/api/v1',
    cliBin: null,
    secretName: 'openrouter_api_key',
    envVar: 'OPENROUTER_API_KEY',
    loginCommand: null,
    modelHint: 'anthropic/claude-sonnet-4',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'chutes-api',
    label: 'Chutes AI',
    authMethod: 'api_key',
    baseUrl: 'https://llm.chutes.ai/v1',
    cliBin: null,
    secretName: 'chutes_api_key',
    envVar: 'CHUTES_API_KEY',
    loginCommand: null,
    modelHint: 'deepseek-ai/DeepSeek-V3',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'opencode-zen',
    label: 'OpenCode Zen (API Key)',
    authMethod: 'api_key',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    cliBin: null,
    secretName: 'opencode_api_key',
    envVar: 'OPENCODE_API_KEY',
    loginCommand: null,
    modelHint: null,
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop Vault required',
  },
  {
    id: 'opencode-go', label: 'OpenCode Go (API Key)', authMethod: 'api_key',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1', cliBin: null,
    secretName: 'opencode_api_key', envVar: 'OPENCODE_API_KEY', loginCommand: null,
    modelHint: null, enabled: true, custom: false, cliInstalled: false,
    vaultKeyPresent: false, envVarPresent: false, authFilePresent: false,
    ready: false, statusSummary: 'Desktop Vault required',
  },
  { id: 'groq-api', label: 'Groq', authMethod: 'api_key', baseUrl: 'https://api.groq.com/openai/v1', cliBin: null, secretName: 'groq_api_key', envVar: 'GROQ_API_KEY', loginCommand: null, modelHint: 'llama-3.3-70b-versatile', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'deepseek-api', label: 'DeepSeek', authMethod: 'api_key', baseUrl: 'https://api.deepseek.com', cliBin: null, secretName: 'deepseek_api_key', envVar: 'DEEPSEEK_API_KEY', loginCommand: null, modelHint: 'deepseek-chat', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'mistral-api', label: 'Mistral AI', authMethod: 'api_key', baseUrl: 'https://api.mistral.ai/v1', cliBin: null, secretName: 'mistral_api_key', envVar: 'MISTRAL_API_KEY', loginCommand: null, modelHint: 'mistral-large-latest', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'xai-api', label: 'xAI (Grok)', authMethod: 'api_key', baseUrl: 'https://api.x.ai/v1', cliBin: null, secretName: 'xai_api_key', envVar: 'XAI_API_KEY', loginCommand: null, modelHint: 'grok-3', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'together-api', label: 'Together AI', authMethod: 'api_key', baseUrl: 'https://api.together.xyz/v1', cliBin: null, secretName: 'together_api_key', envVar: 'TOGETHER_API_KEY', loginCommand: null, modelHint: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'fireworks-api', label: 'Fireworks AI', authMethod: 'api_key', baseUrl: 'https://api.fireworks.ai/inference/v1', cliBin: null, secretName: 'fireworks_api_key', envVar: 'FIREWORKS_API_KEY', loginCommand: null, modelHint: 'accounts/fireworks/models/deepseek-v3', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'perplexity-api', label: 'Perplexity AI', authMethod: 'api_key', baseUrl: 'https://api.perplexity.ai', cliBin: null, secretName: 'perplexity_api_key', envVar: 'PERPLEXITY_API_KEY', loginCommand: null, modelHint: 'sonar-pro', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'cerebras-api', label: 'Cerebras', authMethod: 'api_key', baseUrl: 'https://api.cerebras.ai/v1', cliBin: null, secretName: 'cerebras_api_key', envVar: 'CEREBRAS_API_KEY', loginCommand: null, modelHint: 'llama-3.3-70b', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'nvidia-api', label: 'NVIDIA NIM', authMethod: 'api_key', baseUrl: 'https://integrate.api.nvidia.com/v1', cliBin: null, secretName: 'nvidia_api_key', envVar: 'NVIDIA_API_KEY', loginCommand: null, modelHint: 'meta/llama-3.3-70b-instruct', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'github-models', label: 'GitHub Models', authMethod: 'api_key', baseUrl: 'https://models.github.ai/inference', cliBin: null, secretName: 'github_models_token', envVar: 'GITHUB_TOKEN', loginCommand: null, modelHint: 'openai/gpt-4.1', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'dashscope-api', label: 'Qwen / DashScope (Intl)', authMethod: 'api_key', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', cliBin: null, secretName: 'dashscope_api_key', envVar: 'DASHSCOPE_API_KEY', loginCommand: null, modelHint: 'qwen-plus', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'moonshot-api', label: 'Moonshot / Kimi', authMethod: 'api_key', baseUrl: 'https://api.moonshot.ai/v1', cliBin: null, secretName: 'moonshot_api_key', envVar: 'MOONSHOT_API_KEY', loginCommand: null, modelHint: 'kimi-k2-0711-preview', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'tokenharbor-api', label: 'Token Harbor', authMethod: 'api_key', baseUrl: 'https://tokenharbor.ai/v1', cliBin: null, secretName: 'tokenharbor_api_key', envVar: 'TOKEN_HARBOR_API_KEY', loginCommand: null, modelHint: 'gpt-4.1', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  { id: 'kilocode-api', label: 'Kilo Code Gateway', authMethod: 'api_key', baseUrl: 'https://ai-gateway.kilo.ai/api/v1', cliBin: null, secretName: 'kilocode_api_key', envVar: 'KILO_API_KEY', loginCommand: null, modelHint: 'anthropic/claude-sonnet-4', enabled: true, custom: false, cliInstalled: false, vaultKeyPresent: false, envVarPresent: false, authFilePresent: false, ready: false, statusSummary: 'Desktop Vault required' },
  {
    id: 'ollama-local',
    label: 'Ollama (Local)',
    authMethod: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1',
    cliBin: 'ollama',
    secretName: null,
    envVar: null,
    loginCommand: 'ollama serve',
    modelHint: 'llama3.1',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop probe required',
  },
  {
    id: 'lmstudio-local',
    label: 'LM Studio (Local)',
    authMethod: 'local',
    baseUrl: 'http://127.0.0.1:1234/v1',
    cliBin: null,
    secretName: null,
    envVar: null,
    loginCommand: null,
    modelHint: 'local-model',
    enabled: true,
    custom: false,
    cliInstalled: false,
    vaultKeyPresent: false,
    envVarPresent: false,
    authFilePresent: false,
    ready: false,
    statusSummary: 'Desktop probe required',
  },
];

export function groupProviders(items: ProviderStatus[]) {
  return {
    subscriptions: items.filter((p) => p.authMethod === 'subscription' || p.authMethod === 'oauth'),
    apiKeys: items.filter((p) => p.authMethod === 'api_key'),
    local: items.filter((p) => p.authMethod === 'local'),
  };
}

export function methodBadgeLabel(method: ProviderAuthMethod): string {
  switch (method) {
    case 'subscription':
      return 'Subscription CLI';
    case 'oauth':
      return 'OAuth CLI';
    case 'api_key':
      return 'API key (Vault)';
    case 'local':
      return 'Local (No key)';
  }
}

export interface RemoteModelItem {
  providerId: string;
  providerLabel: string;
  id: string;
  name: string;
  free: boolean;
}

export interface FetchedModelsResult {
  models: RemoteModelItem[];
  error: string;
  notice: string;
}

export async function fetchProviderModels(
  invokeFn: (cmd: string, args?: unknown) => Promise<unknown>,
  providerId?: string,
): Promise<FetchedModelsResult> {
  try {
    const result = await invokeFn('providers_fetch_models', providerId ? { providerId } : undefined);
    const models = Array.isArray(result) ? (result as RemoteModelItem[]) : [];
    return {
      models,
      error: '',
      notice: models.length > 0 ? `Loaded ${models.length} models from providers` : '',
    };
  } catch (reason) {
    const message = reason instanceof Error && reason.message.trim() ? reason.message.trim() : String(reason ?? '').trim() || 'Failed to fetch provider models';
    return { models: [], error: message, notice: '' };
  }
}

export interface ProviderCatalogStatus {
  providerId: string;
  providerLabel: string;
  ok: boolean;
  modelCount: number;
  error: string | null;
  truncated: boolean;
}

export interface ModelCatalogResult {
  models: RemoteModelItem[];
  statuses: ProviderCatalogStatus[];
  incomplete: boolean;
}

export function groupModelsByProvider(models: RemoteModelItem[]) {
  const groups = new Map<string, { providerId: string; providerLabel: string; models: RemoteModelItem[] }>();
  for (const model of models) {
    const existing = groups.get(model.providerId);
    if (existing) {
      existing.models.push(model);
    } else {
      groups.set(model.providerId, {
        providerId: model.providerId,
        providerLabel: model.providerLabel,
        models: [model],
      });
    }
  }
  return [...groups.values()];
}

export function catalogIssueLines(result: Pick<ModelCatalogResult, 'statuses'>): string[] {
  const lines: string[] = [];
  for (const status of result.statuses) {
    if (!status.ok) {
      const reason = status.error?.trim() || 'model list unavailable';
      lines.push(`${status.providerLabel}: ${reason}`);
    } else if (status.truncated) {
      lines.push(`${status.providerLabel}: model list capped at ${status.modelCount}`);
    }
  }
  return lines;
}

export function catalogStatusSummary(result: ModelCatalogResult): string {
  const lines = catalogIssueLines(result);
  if (!result.incomplete && lines.length === 0) return '';
  if (lines.length === 0) {
    return 'Model catalog is partial — some providers returned capped results. Not all models are listed.';
  }
  return `Model catalog is partial (${lines.join('; ')}). Models shown are not the complete catalog.`;
}

export const catalogFilters = ['All', 'Connected', 'Free', 'Subscription', 'API key', 'Local'] as const;
export type CatalogFilter = typeof catalogFilters[number];

export function filterCatalog(providers: ProviderStatus[], models: RemoteModelItem[], query: string, filter: CatalogFilter) {
  const needle = query.trim().toLowerCase();
  const matches = (...fields: string[]) => !needle || fields.some(field => typeof field === 'string' && field.toLowerCase().includes(needle));
  const eligible = providers.filter(provider => {
    switch (filter) {
      case 'Connected': return provider.ready && provider.enabled;
      case 'Subscription': return provider.authMethod === 'subscription' || provider.authMethod === 'oauth';
      case 'Local': return provider.authMethod === 'local';
      case 'API key': return provider.authMethod === 'api_key';
      default: return true;
    }
  });
  const ids = new Set(eligible.map(provider => provider.id));
  const matchingModels = models.filter(model => {
    if (filter === 'Free' && !model.free) return false;
    if (filter !== 'All' && filter !== 'Free' && !ids.has(model.providerId)) return false;
    return matches(model.name, model.id, model.providerId, model.providerLabel);
  });
  const owners = new Set(matchingModels.map(model => model.providerId));
  return {
    models: matchingModels,
    providers: eligible.filter(provider => owners.has(provider.id) ||
      (filter !== 'Free' && matches(provider.id, provider.label, provider.modelHint ?? ''))),
  };
}
