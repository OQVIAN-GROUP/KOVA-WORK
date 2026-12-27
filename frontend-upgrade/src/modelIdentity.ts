export function modelAuthMode(key: string, group?: string): 'subscription' | 'api' {
  const [provider, model = ''] = key.toLowerCase().split('::');
  if (provider === 'opencode-sub' && /^opencode\/(?:big-pickle|[a-z0-9._:+-]+-free)$/.test(model)) return 'api';
  return provider.endsWith('-sub') || group?.toLowerCase() === 'subscriptions' ? 'subscription' : 'api';
}

export function modelGroupLabel(key: string, name: string, group?: string): string {
  if (group?.toLowerCase() === 'subscriptions') {
    const provider = key.split('::')[0];
    const labels: Record<string, string> = { 'claude-sub': 'Claude', 'codex-sub': 'ChatGPT / Codex', 'gemini-sub': 'Gemini' };
    return labels[provider] || name.replace(/\s*\(Subscription\)\s*$/i, '') || group;
  }
  return group?.trim() || key.split('::')[0] || 'Models';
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
