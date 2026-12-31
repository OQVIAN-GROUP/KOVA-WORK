import { useCallback, useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  GATEWAY_PLATFORMS, gatewaySettings, isGatewayConfig, type GatewayPlatform,
  gatewayPlatformLabel,
  parseGatewayConfigList,
  parseTelegramPollingStatus,
  type GatewayConfig,
  type TelegramPollingStatus,
} from '../../gateway';
import type { WorkspaceRecord } from '../../workspace';

export function SettingsGatewayPanel({ workspaces, activeWorkspaceId }: {
  workspaces: WorkspaceRecord[];
  activeWorkspaceId: string | null;
}) {
  const [signingKey, setSigningKey] = useState('');
  const [editing, setEditing] = useState<GatewayPlatform | null>(null);
  const available = isTauri();
  const [configs, setConfigs] = useState<GatewayConfig[] | null>(null);
  const [loading, setLoading] = useState(available);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [telegram, setTelegram] = useState<TelegramPollingStatus | null>(null);

  const load = useCallback(async () => {
    if (!available) return;
    setLoading(true);
    setError('');
    try {
      const list = parseGatewayConfigList(await invoke<unknown>('gateway_configs_list'));
      const poll = parseTelegramPollingStatus(
        await invoke<unknown>('gateway_telegram_poll_status'),
      );
      setTelegram(poll);
      setConfigs(list);
    } catch (reason) {
      setConfigs(null);
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [available]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(config: GatewayConfig) {
    setBusy(config.platform);
    setError('');
    setNotice('');
    try {
      const updated = await invoke<unknown>('gateway_config_set', { config });
      if (!isGatewayConfig(updated) || updated.platform !== config.platform) throw new Error('Invalid gateway response.');
      setConfigs(current => [...(current ?? []).filter(item => item.platform !== updated.platform), updated]);
      setEditing(null);
      setNotice(`${gatewayPlatformLabel(updated.platform)} saved · ${updated.enabled ? 'Enabled' : 'Disabled'}.`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  }

  async function toggleTelegramPolling() {
    if (!telegram) return;
    setBusy('telegram-poll');
    setError('');
    setNotice('');
    try {
      const command = telegram.running
        ? 'gateway_telegram_poll_stop'
        : 'gateway_telegram_poll_start';
      const status = parseTelegramPollingStatus(await invoke<unknown>(command));
      setTelegram(status);
      setNotice(status.running ? 'Telegram long-polling started.' : 'Telegram long-polling stopped.');
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  }

  async function edit(platform: GatewayPlatform) {
    setBusy(platform);
    setNotice('');
    setError('');
    try {
      const detail = await invoke<unknown>('gateway_config_get', {platform});
      if (detail !== null && (!isGatewayConfig(detail) || detail.platform !== platform)) throw new Error('Invalid gateway details');
      setConfigs(rows => [...(rows ?? []).filter(row => row.platform !== platform), ...(detail ? [detail] : [])]);
      setSigningKey(detail?.webhookSecretRef ?? '');
      setEditing(platform);
    } catch { setError('Could not load current gateway settings.'); }
    finally { setBusy(null); }
  }

  async function preview(config: GatewayConfig, sender: string) {
    setBusy(config.platform);
    setNotice('');
    setError('');
    try {
      const result = await invoke<{accepted: number}>('gateway_ingest_webhook', {
        platform: config.platform, dryRun: true, body: sender.trim(), headers: {},
      });
      setNotice(result.accepted ? `Allowed → ${config.workspaceId} · ${config.provider} · ${config.model || 'default'}` :
        'Blocked by the saved sender list or disabled gateway.');
    } catch { setError('Unable to check the saved route.'); }
    finally { setBusy(null); }
  }

  async function storeToken(platform: GatewayPlatform, input: HTMLInputElement, signing: boolean) {
    setBusy(platform);
    setError('');
    setNotice('');
    try {
      await invoke('gateway_credential_set', { platform, signing, value: input.value.trim() });
      input.value = '';
      if (signing) setSigningKey(`gateway_${platform}_signing`);
      setNotice(signing ? 'Signing secret stored. Save settings to apply its vault key.' : `Bot token saved as gateway_${platform}_token in Secret vault.`);
    } catch {
      setError('Could not save the credential. Check Secret vault and try again.');
    } finally {
      setBusy(null);
    }
  }

  const busyNow = busy !== null || loading;
  return (
    <section className="sp-sheet" aria-label="Messaging gateways">
      <div className="sp-sheet-head">
        <div>
          <h2>Messaging gateways</h2>
          <p>Route messages to a workspace through <code>/v1/gateway/&lt;platform&gt;</code> on the local webhook server.</p>
        </div>
        <button type="button" className="sp-btn" onClick={() => { setNotice(''); void load(); }} disabled={!available || busyNow || !!editing}>Refresh</button>
      </div>
      {!available && <p className="sp-inline-pad" role="status">Gateway configuration is available in the desktop app.</p>}
      {loading && <p className="sp-inline-pad" role="status">Loading gateways…</p>}
      {error && <p className="sp-banner sp-banner--error" role="alert">{error}</p>}
      {notice && <p className="sp-inline-pad" role="status">{notice}</p>}
      {available && !loading && configs && GATEWAY_PLATFORMS.map(platform => {
        const cfg = configs.find(c => c.platform === platform);
        const poll = platform === 'telegram' ? telegram : null;
        const tokenKey = `gateway_${platform}_token`;
        const workspaceId = cfg?.workspaceId ?? activeWorkspaceId ?? '';
        return <div key={platform}>
          <div className="sp-row">
            <div className="sp-row-label">
              <strong className="sp-row-title">{gatewayPlatformLabel(platform)}</strong>
              <p className="sp-row-desc">{cfg
                ? `${cfg.enabled ? 'Enabled' : 'Disabled'} · ${workspaces.find(w => w.id === workspaceId)?.name ?? workspaceId} · ${cfg.allowedSenders.length} allowed senders`
                : 'Not configured'}</p>
              {poll && <p className="sp-row-desc">Polling {poll.running ? 'running' : 'stopped'} · Last update {poll.lastUpdateId} {poll.lastError}</p>}
            </div>
            <div className="sp-control-inline">
              {poll && (cfg?.enabled || poll.running) && <button className="sp-btn" type="button"
                disabled={busyNow || !!editing} onClick={() => void toggleTelegramPolling()}>
                {poll.running ? 'Stop polling' : 'Start polling'}
              </button>}
              {cfg && <button type="button" className="sp-btn" disabled={busyNow || !!editing || poll?.running}
                onClick={() => void save({ ...cfg, enabled: !cfg.enabled })}>{cfg.enabled ? 'Disable' : 'Enable'}</button>}
              <button type="button" className="sp-btn" disabled={busyNow || !!editing || poll?.running}
                onClick={() => void edit(platform)}>
                {cfg ? 'Edit' : 'Set up'}
              </button>
            </div>
          </div>
          {editing === platform && <>
            {[false,true].map(signing => <form className="sp-form-grid" key={String(signing)} onSubmit={event => {
              event.preventDefault();
              const token = event.currentTarget.elements.namedItem('token') as HTMLInputElement;
              if (token.value.trim()) void storeToken(platform, token, signing);
            }}>
              <div className="sp-field">
                <label htmlFor={'gateway-token-' + signing}>{signing ? `Signing secret · gateway_${platform}_signing` : 'Bot token · ' + tokenKey}</label>
                <input id={'gateway-token-' + signing} name="token" className="sp-input" type="password" autoComplete="new-password" required disabled={busyNow} />
              </div>
              <div className="sp-control-inline">
                <button className="sp-btn" type="submit" disabled={busyNow}>Save or replace {signing ? 'signing secret' : 'token'}</button>
                <span className="sp-row-desc">Saves separately in Secret vault.</span>
              </div>
            </form>)}
            {cfg && <form className="sp-form-grid" onSubmit={event => {
              event.preventDefault();
              void preview(cfg, String(new FormData(event.currentTarget).get('sender')));
            }}>
              <div className="sp-field">
                <label htmlFor="gateway-sender">Test sender ID</label>
                <input className="sp-input" name="sender" id="gateway-sender" required defaultValue={cfg.allowedSenders[0]} />
              </div>
              <div className="sp-control-inline">
                <button className="sp-btn" disabled={busyNow}>Send Test Event</button>
                <small>Dry run of saved routing only. No messages or jobs.</small>
              </div>
            </form>}
            <form className="sp-form-grid" onSubmit={event => {
              event.preventDefault();
              try { void save(gatewaySettings(platform, cfg, new FormData(event.currentTarget))); }
              catch (reason) { setError(String(reason)); }
            }}>
              <div className="sp-field">
                <label htmlFor="gateway-ws">Workspace</label>
                <select id="gateway-ws" name="workspaceId" className="sp-select" defaultValue={workspaceId} required>
                  <option value="">Select workspace</option>
                  {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                  {workspaceId && !workspaces.some(w => w.id === workspaceId) && <option value={workspaceId}>{workspaceId}</option>}
                </select>
              </div>
              <div className="sp-field">
                <label htmlFor="gateway-signing-key">Webhook secret vault key</label>
                <input id="gateway-signing-key" name="webhookSecretRef" className="sp-input" value={signingKey} onChange={event => setSigningKey(event.target.value)} />
              </div>
              {[
                ['vaultKeyRef', 'Token vault key', cfg?.vaultKeyRef ?? tokenKey],

                ['repoCwd', 'Repository path', cfg?.repoCwd],
                ['provider', 'Provider ID', cfg?.provider ?? 'openai-api'],
                ['model', 'Model ID (optional)', cfg?.model],
                ['accountId', platform === 'whatsapp' ? 'Phone number ID' : 'Account ID (optional)', cfg?.accountId],
              ].map(([name, title, value]) => <div className="sp-field" key={name}>
                <label htmlFor={`gateway-${name}`}>{title}</label>
                <input id={`gateway-${name}`} className="sp-input" name={name!} defaultValue={value ?? ''}
                  required={name === 'vaultKeyRef' || name === 'provider'} />
              </div>)}
              <div className="sp-field">
                <label htmlFor="gateway-mode">Permission mode</label>
                <select className="sp-select" id="gateway-mode" name="permissionMode" defaultValue={cfg?.permissionMode ?? 'ask'}>
                  <option value="plan">Plan</option><option value="ask">Ask</option><option value="manual">Manual</option>
                  {cfg && !['ask', 'manual', 'plan'].includes(cfg.permissionMode) && <option value={cfg.permissionMode}>{cfg.permissionMode}</option>}
                </select>
              </div>
              <div className="sp-field" style={{gridColumn: '1 / -1'}}>
                <label htmlFor="gateway-senders">Allowed sender IDs · Separate with commas. Leave blank to block everyone.</label>
                <input className="sp-input" name="senders" id="gateway-senders" defaultValue={cfg?.allowedSenders.join(', ')} />
              </div>
              <div className="sp-control-inline" style={{gridColumn: '1 / -1'}}>
                <button type="submit" className="sp-btn sp-btn--primary" disabled={busyNow}>Save settings</button>
                <button type="button" className="sp-btn" disabled={busyNow} onClick={() => setEditing(null)}>Cancel</button>
              </div>
            </form>
          </>}
        </div>;
      })}
    </section>
  );
}
