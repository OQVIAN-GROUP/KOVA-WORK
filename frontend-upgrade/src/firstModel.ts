import type { ModelCatalogResult, ProviderStatus } from './providersCatalog';

export function firstReadyModel(catalog: ModelCatalogResult, providers: ProviderStatus[]) {
  const verified = new Set(catalog.statuses.filter(s => s.ok && s.modelCount > 0).map(s => s.providerId));
  const ready = new Set(providers.filter(p => p.enabled && (p.ready || p.authMethod === 'local') && verified.has(p.id)).map(p => p.id));
  const model = catalog.models.find(m => ready.has(m.providerId));
  if (model) return { key: `${model.providerId}::${model.id}`, name: model.name, group: model.providerLabel };
  // Claude Code chooses its own current default and has no supported model-list command.
  const claude = providers.find(p => p.id === 'claude-sub' && p.enabled && p.ready && p.cliInstalled);
  return claude ? { key: claude.id, name: claude.label, group: 'Subscriptions' } : null;
}
