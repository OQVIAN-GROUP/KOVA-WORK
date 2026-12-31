import ProviderLogin from './ProviderLogin';
import { Copy, Ellipsis, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { LoadingSkeleton } from '../../UiStates';
import ConnectProviderModal from '../../components/ConnectProviderModal';
import { modelLogo } from '../../modelPresentation';
import './model-router.css';
import { PROVIDERS_CHANGED_EVENT } from '../../connectProviderLogic';
import { capabilityChips, fetchProviderCapabilities, type ProviderCapabilities } from '../../providersCapabilities';
import {
  PREVIEW_PROVIDERS,
  groupProviders, catalogFilters, filterCatalog, type CatalogFilter,
  groupModelsByProvider,
  fetchProviderModels,
  methodBadgeLabel,
  type ProviderAuthMethod,
  type ProviderStatus,
  type RemoteModelItem,
} from '../../providersCatalog';
import {
  fetchLocalDiscoveredModels,
  localDiscoveryStatus,
  type LocalDiscoveredModel,
} from '../../providersLocalDiscovery';

const PAGE_SIZE = 40;

interface ProviderProbeResult {
  id: string;
  ok: boolean;
  kind: string;
  summary: string;
}

export default function SettingsProvidersPanel() {
  const available = isTauri();
  const [providers, setProviders] = useState<ProviderStatus[]>(available ? [] : PREVIEW_PROVIDERS);
  const [capabilities, setCapabilities] = useState<Record<string, ProviderCapabilities>>({});
  const [loading, setLoading] = useState(available);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [probeNotes, setProbeNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [showAdd, setShowAdd] = useState(false);
  const [showQuickConnect, setShowQuickConnect] = useState(false);
  const [models, setModels] = useState<RemoteModelItem[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [modelsNotice, setModelsNotice] = useState('');
  const [newId, setNewId] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newMethod, setNewMethod] = useState<ProviderAuthMethod>('api_key');
  const [newBaseUrl, setNewBaseUrl] = useState('');
  const [newCliBin, setNewCliBin] = useState('');
  const [newModelHint, setNewModelHint] = useState('');
  const [localModels, setLocalModels] = useState<LocalDiscoveredModel[]>([]);
  const [localDiscoveryLoading, setLocalDiscoveryLoading] = useState(false);

  const loadProviders = useCallback(async () => {
    if (!available) return;
    setLoading(true);
    setError('');
    try {
      const result = await invoke<ProviderStatus[]>('providers_list');
      setProviders(Array.isArray(result) ? result : []);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [available]);

  const loadLocalDiscovery = useCallback(async () => {
    if (!available) {
      setLocalDiscoveryLoading(false);
      setLocalModels([]);
      return;
    }
    setLocalDiscoveryLoading(true);
    try {
      const models = await fetchLocalDiscoveredModels();
      setLocalModels(models);
    } catch (reason) {
      setLocalModels([]);
    } finally {
      setLocalDiscoveryLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (!available) return;
    void loadProviders();
    void loadLocalDiscovery();
  }, [available, loadProviders, loadLocalDiscovery]);

  useEffect(() => {
    void fetchProviderCapabilities().then(setCapabilities);
  }, []);

  function replaceProvider(updated: ProviderStatus) {
    setProviders((prev) => {
      const exists = prev.some((p) => p.id === updated.id);
      return exists ? prev.map((p) => (p.id === updated.id ? updated : p)) : [...prev, updated];
    });
  }

  async function saveApiKey(id: string) {
    const value = (keyDrafts[id] ?? '').trim();
    if (!available || !value || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      const updated = await invoke<ProviderStatus>('providers_set_api_key', { id, apiKey: value });
      replaceProvider(updated);
      setKeyDrafts((prev) => ({ ...prev, [id]: '' }));
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: updated.id } }));
      setNotice(`Saved API key for ${updated.label} to OS Keychain / Vault`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleEnabled(item: ProviderStatus) {
    if (!available || busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const updated = await invoke<ProviderStatus>('providers_toggle', { id: item.id, enabled: !item.enabled });
      replaceProvider(updated);
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: updated.id } }));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function probeProvider(item: ProviderStatus) {
    if (!available || busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const res = await invoke<ProviderProbeResult>('providers_test', { id: item.id });
      setProbeNotes((prev) => ({ ...prev, [item.id]: { ok: res.ok, text: res.summary } }));
    } catch (reason) {
      setProbeNotes((prev) => ({ ...prev, [item.id]: { ok: false, text: String(reason) } }));
    } finally {
      setBusyId(null);
    }
  }

  async function refreshModels(providerId?: string) {
    if (!available) return;
    setModelsLoading(true);
    setModelsError('');
    setModelsNotice('');
    try {
      const result = await fetchProviderModels(invoke as (cmd: string, args?: unknown) => Promise<unknown>, providerId);
      if (result.error) {
        setModelsError(result.error);
        return;
      }
      setPage(0);
      setModels(previous => providerId
        ? [...result.models, ...previous.filter(model => model.providerId !== providerId)]
        : result.models);
      if (result.notice) setModelsNotice(result.notice);
    } finally {
      setModelsLoading(false);
    }
  }

  async function removeCustom(item: ProviderStatus) {
    if (!available || busyId || !item.custom) return;
    setBusyId(item.id);
    setError('');
    setNotice('');
    try {
      await invoke<boolean>('providers_remove_custom', { id: item.id });
      setProviders((prev) => prev.filter((p) => p.id !== item.id));
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: item.id } }));
      setNotice(`Removed custom provider ${item.label}`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setNotice(`Copied login command: ${command}`);
    } catch {
      setNotice(`Run in terminal: ${command}`);
    }
  }

  async function launchCliLogin(item: ProviderStatus) {
    if (!available || busyId) return;
    setBusyId(item.id);
    setError('');
    setNotice('');
    try {
      await invoke('providers_launch_cli_login', { id: item.id });
      setNotice(`Launched sign-in for ${item.label}. Finish in your browser — KOVA will refresh when you return.`);
      const onReturn = () => {
        void loadProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: item.id } }));
      };
      window.addEventListener('focus', onReturn, { once: true });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function submitCustom(event: FormEvent) {
    event.preventDefault();
    if (!available || busyId) return;
    setBusyId('custom-add');
    setError('');
    setNotice('');
    try {
      const updated = await invoke<ProviderStatus>('providers_upsert_custom', {
        input: {
          id: newId.trim(),
          label: newLabel.trim(),
          authMethod: newMethod,
          baseUrl: newBaseUrl.trim() || null,
          cliBin: newCliBin.trim() || null,
          modelHint: newModelHint.trim() || null,
        },
      });
      replaceProvider(updated);
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: updated.id } }));
      setNewId('');
      setNewLabel('');
      setNewBaseUrl('');
      setNewCliBin('');
      setNewModelHint('');
      setShowAdd(false);
      setNotice(`Added provider ${updated.label}`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CatalogFilter>('All');
  const [page, setPage] = useState(0);
  const catalog = useMemo(() => filterCatalog(providers, models, query, filter), [providers, models, query, filter]);
  const grouped = useMemo(() => groupProviders(catalog.providers), [catalog]);
  const pages = Math.ceil(catalog.models.length / PAGE_SIZE);
  const current = Math.min(page, Math.max(0, pages - 1));
  const modelGroups = useMemo(() => groupModelsByProvider(
    catalog.models.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE),
  ), [catalog, current]);


  function renderGroup(title: string, desc: string, items: ProviderStatus[]) {
    if (!items.length) return null;
    return (
      <div key={title} className="sp-group-block">
        <div className="sp-inline-pad">
          <strong className="sp-row-title">{title}</strong>
          <p className="sp-row-desc">{desc}</p>
        </div>
        <div className="provider-bento">
          {items.map((item) => {
            const probe = probeNotes[item.id];
            const tagClass = !available
              ? 'sp-status-tag sp-status-tag--off'
              : probe?.ok === false
                ? 'sp-status-tag sp-status-tag--warn'
                : item.ready
                  ? 'sp-status-tag sp-status-tag--ok'
                : 'sp-status-tag sp-status-tag--warn';
            const tagLabel = !available
              ? 'Preview'
              : item.ready
                ? probe?.ok === false ? 'Test failed' : probe?.ok ? 'Verified' : 'Configured'
                : 'Setup needed';

            const logo = modelLogo(item.id, item.label);
            return (
              <article key={item.id} className="provider-card" aria-label={item.label}>
                <div className="provider-card-head">
                  <span className="provider-card-logo" aria-hidden="true">
                    {logo ? <img src={logo} alt="" /> : item.label.slice(0, 2).toUpperCase()}
                  </span>
                  <div className="sp-row-label">
                    <span className="sp-row-title">{item.label}</span>
                    <div className="sp-control-inline">
                      <span className={tagClass}>{tagLabel}</span>
                      <span className="sp-status-tag sp-status-tag--off">{methodBadgeLabel(item.authMethod)}</span>
                    </div>
                    <span className="sp-control-inline-cap-chips">
                      {capabilities[item.id.toLowerCase()] ? capabilityChips(capabilities[item.id.toLowerCase()]).map((chip: string) => (
                        <span key={chip} className="sp-cap-chip">{chip}</span>
                      )) : null}
                    </span>
                  </div>
                </div>
                <p className="sp-row-desc" role={probe && !probe.ok ? 'alert' : undefined}>
                  {probe ? probe.text : item.statusSummary}
                  {item.baseUrl ? ` · ${item.baseUrl}` : ''}
                  {item.secretName ? ` · Vault: ${item.secretName}` : ''}
                </p>

                <div className="provider-card-actions sp-control-inline">
                  {available && item.authMethod === 'api_key' && !item.ready && !item.vaultKeyPresent && (
                    <input className="sp-input" type="password" autoComplete="off" placeholder="Paste API key"
                      aria-label={`API key for ${item.label}`} value={keyDrafts[item.id] ?? ''} disabled={busyId !== null}
                      onChange={e => setKeyDrafts(prev => ({ ...prev, [item.id]: e.target.value }))} />
                  )}
                  {available && item.authMethod === 'api_key' && !item.ready && !item.vaultKeyPresent ? (
                    <button type="button" className="sp-btn sp-btn--primary"
                      disabled={busyId !== null || !(keyDrafts[item.id] ?? '').trim()}
                      onClick={() => void saveApiKey(item.id)}>{busyId === item.id ? 'Saving' : 'Save key'}</button>
                  ) : available && item.loginCommand && !item.ready && (item.authMethod === 'subscription' || item.authMethod === 'oauth') ? (
                    <button type="button" className="sp-btn sp-btn--primary"
                      disabled={busyId !== null || !item.cliInstalled}
                      title={!item.cliInstalled ? `Install ${item.cliBin ?? 'CLI'} on PATH first` : `Launch ${item.loginCommand}`}
                      onClick={() => void launchCliLogin(item)}>Sign in</button>
                  ) : available && !item.enabled ? (
                    <button type="button" className="sp-btn sp-btn--primary" disabled={busyId !== null}
                      onClick={() => void toggleEnabled(item)}>Enable</button>
                  ) : available ? (
                    <button type="button" className="sp-btn sp-btn--primary" disabled={busyId !== null}
                      onClick={() => void probeProvider(item)}>Test</button>
                  ) : null}
                  {(item.loginCommand || available) && <details className="provider-card-more">
                    <summary aria-label={`More actions for ${item.label}`} title="More actions"><Ellipsis size={16} aria-hidden /></summary>
                    <div className="sp-control-inline">
                      {available && item.enabled && (
                        <button type="button" className="sp-btn" disabled={modelsLoading || busyId !== null}
                          onClick={() => void refreshModels(item.id)}>Refresh models</button>
                      )}
                      {item.loginCommand && <button type="button" className="sp-btn sp-btn--quiet"
                        aria-label="Copy login command" title="Copy login command" onClick={() => void copyCommand(item.loginCommand!)}><Copy size={15} aria-hidden /></button>}
                      {available && item.loginCommand && item.cliInstalled && (item.authMethod === 'subscription' || item.authMethod === 'oauth') && item.ready &&
                        <button type="button" className="sp-btn" disabled={busyId !== null} onClick={() => void launchCliLogin(item)}>Sign in again</button>}
                      {available && item.authMethod === 'api_key' && item.vaultKeyPresent && <>
                        <input className="sp-input" type="password" autoComplete="off" placeholder="Replace Vault key"
                          aria-label={`Replacement API key for ${item.label}`} value={keyDrafts[item.id] ?? ''} disabled={busyId !== null}
                          onChange={e => setKeyDrafts(prev => ({ ...prev, [item.id]: e.target.value }))} />
                        <button type="button" className="sp-btn" disabled={busyId !== null || !(keyDrafts[item.id] ?? '').trim()}
                          onClick={() => void saveApiKey(item.id)}>Save key</button>
                      </>}
                      {available && ((!item.ready && item.authMethod === 'api_key') ||
                        (!item.ready && Boolean(item.loginCommand)) || !item.enabled) && <button type="button" className="sp-btn" disabled={busyId !== null}
                        onClick={() => void probeProvider(item)}>Test</button>}
                      {available && <button type="button" className="sp-btn sp-btn--quiet" disabled={busyId !== null}
                        onClick={() => void toggleEnabled(item)}>{item.enabled ? 'Disable' : 'Enable'}</button>}
                      {available && item.custom && <button type="button" className="sp-btn sp-btn--danger" disabled={busyId !== null}
                        onClick={() => { if (window.confirm(`Remove custom provider ${item.label}?`)) void removeCustom(item); }}>Remove</button>}
                    </div>
                  </details>}
                </div>
              </article>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <section className="sp-sheet" aria-labelledby="sp-heading-providers">
      <div className="sp-sheet-head">
        <div>
          <h2 id="sp-heading-providers">Providers &amp; auth</h2>
          <p>Use existing CLI subscriptions, Vault-backed API keys, OAuth CLIs, or zero-key local servers</p>
        </div>
        <div className="sp-control-inline">
          <button type="button" className="sp-btn" onClick={() => setShowQuickConnect(true)}>
            Quick connect
          </button>
          {available && (
            <>
              <button type="button" className="sp-btn" onClick={() => setShowAdd((v) => !v)}>
                {showAdd ? 'Close' : 'Add provider'}
              </button>
              <button
                type="button"
                className="sp-btn sp-btn--quiet"
                disabled={loading || busyId !== null}
                aria-label="Refresh providers" title="Refresh providers"
                onClick={() => void loadProviders()}
              >
                <RefreshCw size={15} aria-hidden />
              </button>
              {available && (
                <>
                  <button
                    type="button"
                    className="sp-btn"
                    disabled={modelsLoading || busyId !== null}
                    onClick={() => void refreshModels()}
                  >
                    Refresh Models
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {available && <ProviderLogin refresh={loadProviders} />}

      {!available && (
        <div className="sp-inline-pad">
          <div className="sp-empty-inline" role="status">
            <strong>Browser preview</strong>
            <p>Open the Tauri desktop app to detect signed-in CLIs, save API keys to the OS Keychain / Vault, and probe local servers</p>
          </div>
        </div>
      )}

      {error && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--error" role="alert">{error}</div>
        </div>
      )}

      {notice && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--success" role="status">{notice}</div>
        </div>
      )}

      {modelsLoading && (
        <div className="sp-inline-pad">
          <LoadingSkeleton label="Loading models" count={6} variant="row" />
        </div>
      )}

      {modelsError && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--error" role="alert">{modelsError}</div>
        </div>
      )}

      {modelsNotice && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--success" role="status">{modelsNotice}</div>
        </div>
      )}

      <div className="sp-inline-pad sp-control-inline">
        <input type="search" className="sp-input" style={{ flex: '1 1 220px', minWidth: 0 }}
          aria-label="Search providers and models" placeholder="Search providers and models"
          value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
        <div className="sp-control-inline" role="group" aria-label="Provider filters">
          {catalogFilters.map(option => (
            <button key={option} type="button" className="sp-seg-btn" aria-pressed={option === filter}
              onClick={() => { setFilter(option); setPage(0); }}>{option}</button>
          ))}
        </div>
      </div>

      {!loading && !modelsLoading && !catalog.providers.length && !catalog.models.length && (
        <p className="sp-inline-pad sp-row-desc" role="status">
          {available && !models.length ? 'Refresh Models to include live models in this search.' : 'No matching providers or models.'}
        </p>
      )}

      {available && catalog.models.length > 0 && (
        <div className="sp-inline-pad">
          <div className="sp-control-inline">
            <strong>Live models ({catalog.models.length})</strong>
            {pages > 1 && <>
              <button type="button" className="sp-btn" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
              <span className="sp-caption" role="status">Page {current + 1} of {pages}</span>
              <button type="button" className="sp-btn" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>Next</button>
            </>}
          </div>
          {modelGroups.map(
            ({ providerId, providerLabel, models: providerModels }) => (
              <div key={providerId} className="sp-model-block">
                <div className="sp-model-header">
                  <strong>{providerLabel || providerId}</strong>
                  <span className="sp-model-count">{providerModels.length} shown</span>
                </div>
                <ul className="sp-model-list">
                  {providerModels.map((model) => (
                    <li key={model.id} className="sp-model-item">
                      <span className="sp-model-name">{model.name}</span>
                      <span className="sp-model-free">{model.free ? 'Free' : ''}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      )}

      {available && showAdd && (
        <form className="sp-form-grid" onSubmit={(e) => void submitCustom(e)}>
          <div className="sp-field">
            <label htmlFor="sp-prov-id">Provider ID</label>
            <input id="sp-prov-id" className="sp-input" placeholder="deepseek-api" value={newId} onChange={(e) => setNewId(e.target.value)} required />
          </div>
          <div className="sp-field">
            <label htmlFor="sp-prov-label">Display name</label>
            <input id="sp-prov-label" className="sp-input" placeholder="DeepSeek API" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} required />
          </div>
          <div className="sp-field">
            <label htmlFor="sp-prov-method">Auth method</label>
            <select id="sp-prov-method" className="sp-input" value={newMethod} onChange={(e) => setNewMethod(e.target.value as ProviderAuthMethod)}>
              <option value="api_key">API key (Vault)</option>
              <option value="subscription">Subscription CLI</option>
              <option value="oauth">OAuth CLI</option>
              <option value="local">Local (No key)</option>
            </select>
          </div>
          {(newMethod === 'api_key' || newMethod === 'local') && (
            <div className="sp-field">
              <label htmlFor="sp-prov-url">Base URL</label>
              <input id="sp-prov-url" className="sp-input" placeholder={newMethod === 'local' ? 'http://127.0.0.1:11434/v1' : 'https://api.deepseek.com/v1'} value={newBaseUrl} onChange={(e) => setNewBaseUrl(e.target.value)} required />
            </div>
          )}
          {(newMethod === 'subscription' || newMethod === 'oauth') && (
            <div className="sp-field">
              <label htmlFor="sp-prov-cli">CLI binary</label>
              <input id="sp-prov-cli" className="sp-input" placeholder="my-cli" value={newCliBin} onChange={(e) => setNewCliBin(e.target.value)} required />
            </div>
          )}
          <div className="sp-field">
            <label htmlFor="sp-prov-model">Model hint (optional)</label>
            <input id="sp-prov-model" className="sp-input" placeholder="deepseek-chat" value={newModelHint} onChange={(e) => setNewModelHint(e.target.value)} />
          </div>
          <div className="sp-control-inline">
            <button type="submit" className="sp-btn sp-btn--primary" disabled={busyId !== null}>
              Save provider
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="sp-inline-pad">
          <LoadingSkeleton label="Loading providers" count={4} variant="row" />
        </div>
      ) : (
        <>
          {renderGroup(
            'Subscriptions & OAuth CLIs',
            'Reuse existing Claude, Codex/ChatGPT, Gemini, or OpenCode sign-ins without duplicating tokens',
            grouped.subscriptions,
          )}
          {renderGroup(
            'API key providers (Vault)',
            'Keys are stored write-only in the OS Keychain or 0600 file vault and never echoed back',
            grouped.apiKeys,
          )}
          {renderGroup(
            'Local endpoints (No key)',
            'Loopback OpenAI-compatible servers probed over TCP with zero cloud credentials',
            grouped.local,
          )}
          {available && (
            <>
              <div className="sp-inline-pad">
                <div className="sp-cap-row">
                  <span className="sp-discovery-chip">Local discovery</span>
                  {localDiscoveryLoading ? (
                    <span className="sp-discovery-chip">Scanning…</span>
                  ) : localModels.length > 0 ? (
                    <>
                      <span className="sp-discovery-chip">{localModels.length} found</span>
                      {localModels.map((m) => (
                        <span className="sp-discovery-chip" key={m.providerId + '::' + m.id}>
                          {m.label}
                        </span>
                      ))}
                    </>
                  ) : (
                    <span className="sp-discovery-chip">Offline</span>
                  )}
                  <button
                    type="button"
                    className="sp-btn sp-btn--quiet"
                    disabled={localDiscoveryLoading}
                    onClick={() => void loadLocalDiscovery()}
                  >
                    {localDiscoveryLoading ? 'Scanning' : 'Refresh'}
                  </button>
                </div>
                <p className="sp-caption">
                  Detected local Ollama / LM Studio servers on loopback. Click Refresh to re-scan.
                </p>
              </div>
            </>
          )}
        </>
      )}
      <ConnectProviderModal
        open={showQuickConnect}
        onClose={() => setShowQuickConnect(false)}
        onConnected={replaceProvider}
      />
    </section>
  );
}
