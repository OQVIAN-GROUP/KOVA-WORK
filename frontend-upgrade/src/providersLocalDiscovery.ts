import { invoke, isTauri } from '@tauri-apps/api/core';

/** Mirrors the Rust `LocalDiscoveredModel` payload (camelCase over IPC). */
export interface LocalDiscoveredModel {
  providerId: string;
  id: string;
  label: string;
  baseUrl: string;
}

export interface LocalDiscoveryStatus {
  count: number;
  providers: string[];
  status: 'running' | 'offline';
}

const LOCAL_PROVIDER_LABELS: Record<string, string> = {
  'ollama-local': 'Ollama (Local)',
  'lmstudio-local': 'LM Studio (Local)',
};

export function localProviderLabel(providerId: string): string {
  return LOCAL_PROVIDER_LABELS[providerId] ?? providerId;
}

export function isLocalProviderId(providerId: string): boolean {
  return providerId === 'ollama-local' || providerId === 'lmstudio-local';
}

/** Validates a single local discovery row returned by `providers_discover_local`. */
export function parseLocalDiscoveredModel(raw: unknown): LocalDiscoveredModel | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const providerId = typeof record.providerId === 'string' ? record.providerId.trim() : '';
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (!providerId || !id) return null;
  const label =
    typeof record.label === 'string' && record.label.trim()
      ? record.label.trim()
      : id;
  const baseUrl =
    typeof record.baseUrl === 'string' && record.baseUrl.trim()
      ? record.baseUrl.trim()
      : '';
  return { providerId, id, label, baseUrl };
}

/** Parses the full `providers_discover_local` response, de-duplicating by provider::model. */
export function parseLocalDiscoveryResponse(raw: unknown): LocalDiscoveredModel[] {
  if (!Array.isArray(raw)) return [];
  const models: LocalDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const model = parseLocalDiscoveredModel(item);
    if (!model) continue;
    const key = `${model.providerId}::${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return models;
}

/**
 * Best-effort local provider discovery. Never throws: when neither Ollama nor
 * LM Studio is running, the backend returns an empty list and this resolves
 * cleanly to zero discovered models.
 */
export async function fetchLocalDiscoveredModels(): Promise<LocalDiscoveredModel[]> {
  if (!isTauri()) return [];
  try {
    const rows = await invoke<unknown[]>('providers_discover_local');
    return parseLocalDiscoveryResponse(rows);
  } catch {
    return [];
  }
}

/** Summarizes a discovery result for status UI text. */
export function localDiscoveryStatus(models: LocalDiscoveredModel[]): LocalDiscoveryStatus {
  const providers = [...new Set(models.map((m) => localProviderLabel(m.providerId)))];
  return {
    count: models.length,
    providers,
    status: models.length > 0 ? 'running' : 'offline',
  };
}
