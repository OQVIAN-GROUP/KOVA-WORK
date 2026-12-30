import { useCallback, useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  GATEWAY_PLATFORMS,
  gatewayPlatformLabel,
  parseGatewayConfigList,
  parseTelegramPollingStatus,
  type GatewayConfig,
  type TelegramPollingStatus,
} from '../../gateway';

/**
 * Minimal Gateway status/config panel (Issue #454).
 * Shows configured platforms and Vault key references only; raw tokens never
 * cross this UI boundary.
 */
export function SettingsGatewayPanel() {
  const available = isTauri();
  const [configs, setConfigs] = useState<GatewayConfig[]>([]);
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
      setConfigs(list);
      const poll = parseTelegramPollingStatus(
        await invoke<unknown>('gateway_telegram_poll_status'),
      );
      setTelegram(poll);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [available]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggleConfig(config: GatewayConfig) {
    setBusy(config.platform);
    setError('');
    setNotice('');
    try {
      const updated = await invoke<GatewayConfig>('gateway_config_set', {
        config: { ...config, enabled: !config.enabled },
      });
      setConfigs((current) =>
        current.map((item) => (item.platform === updated.platform ? updated : item)),
      );
      setNotice(`${gatewayPlatformLabel(updated.platform)} ${updated.enabled ? 'enabled' : 'disabled'}.`);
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

  const byPlatform = new Map(configs.map((cfg) => [cfg.platform.toLowerCase(), cfg]));

  return (
    <section className="sp-card" aria-label="Messaging gateways">
      <div className="sp-card-head">
        <div>
          <h3>Messaging gateways</h3>
          <p>
            Live inbound webhooks live at <code>/v1/gateway/&lt;platform&gt;</code> on the local
            webhook server. Credentials stay in the Secret Vault and are referenced by key only.
          </p>
        </div>
        <button type="button" className="ops-btn ops-btn--sm" onClick={() => void load()} disabled={!available || loading}>
          Refresh
        </button>
      </div>

      {!available && <p role="status">Gateway configuration is available in the desktop app.</p>}
      {loading && <p role="status">Loading gateway configuration…</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {available && !loading && (
        <div className="sp-gateway-list">
          {GATEWAY_PLATFORMS.map((platform) => {
            const cfg = byPlatform.get(platform);
            return (
              <div key={platform} className="sp-gateway-row">
                <div>
                  <strong>{gatewayPlatformLabel(platform)}</strong>
                  {cfg ? (
                    <p>
                      {cfg.enabled ? 'Enabled' : 'Disabled'} · vault key{' '}
                      <code>{cfg.vaultKeyRef}</code>
                      {cfg.webhookSecretRef ? (
                        <>
                          {' '}· webhook secret <code>{cfg.webhookSecretRef}</code>
                        </>
                      ) : null}
                      {' '}· {cfg.allowedSenders.length} allowed sender(s)
                    </p>
                  ) : (
                    <p>Not configured. Store a gateway config in the Vault to enable it.</p>
                  )}
                </div>
                <div>
                  {cfg && (
                    <button
                      type="button"
                      className="ops-btn ops-btn--sm"
                      disabled={busy === platform}
                      onClick={() => void toggleConfig(cfg)}
                    >
                      {cfg.enabled ? 'Disable' : 'Enable'}
                    </button>
                  )}
                  {platform === 'telegram' && telegram && (
                    <button
                      type="button"
                      className="ops-btn ops-btn--sm"
                      disabled={busy === 'telegram-poll'}
                      onClick={() => void toggleTelegramPolling()}
                    >
                      {telegram.running ? 'Stop polling' : 'Start polling'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {telegram && (
            <p className="sp-gateway-poll">
              Telegram polling: {telegram.running ? 'running' : 'stopped'} · last update id{' '}
              {telegram.lastUpdateId}
              {telegram.lastError ? ` · last error: ${telegram.lastError}` : ''}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
