import { invoke, isTauri } from '@tauri-apps/api/core';
import { PREVIEW_PROVIDERS } from './providersCatalog';

export interface ProviderCapabilities {
  isCli: boolean;
  isLocal: boolean;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsReasoningEffort: boolean;
}

/** Capability chips derived from a provider's live capabilities. Order matters for rendering. */
export type CapChip = 'CLI' | 'Local' | 'API' | 'Reasoning';

export function capabilityChips(caps: ProviderCapabilities): CapChip[] {
  const chips: CapChip[] = [];
  if (caps.isCli) chips.push('CLI');
  else if (caps.isLocal) chips.push('Local');
  else chips.push('API');
  if (caps.supportsReasoningEffort) chips.push('Reasoning');
  return chips;
}

type CapsEntry = [string, ProviderCapabilities];

export async function fetchProviderCapabilities(): Promise<Record<string, ProviderCapabilities>> {
  if (!isTauri()) return previewCapabilities();
  try {
    const entries = await invoke<CapsEntry[]>('providers_capabilities');
    const map: Record<string, ProviderCapabilities> = {};
    for (const [id, caps] of entries) {
      map[id.toLowerCase()] = caps;
    }
    return map;
  } catch {
    return previewCapabilities();
  }
}

function previewCapabilities(): Record<string, ProviderCapabilities> {
  const map: Record<string, ProviderCapabilities> = {};
  for (const p of PREVIEW_PROVIDERS) {
    map[p.id.toLowerCase()] = {
      isCli: p.authMethod === 'subscription' || p.authMethod === 'oauth',
      isLocal: p.authMethod === 'local',
      supportsStreaming: true,
      supportsTools: true,
      supportsReasoningEffort: p.id.includes('codex') || p.id.includes('claude') || p.id.includes('gemini') || p.id.includes('o1') || p.id.includes('o3') || p.id.includes('o4'),
    };
  }
  return map;
}

export function providerKey(modelKey: string | undefined): string | undefined {
  if (!modelKey || typeof modelKey !== 'string') return undefined;
  return modelKey.split('::')[0].toLowerCase();
}
