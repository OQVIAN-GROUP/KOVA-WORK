import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  describeUpdateResult,
  formatUpdateVersion,
  parseUpdateCheckResult,
  readDismissedUpdateVersion,
  shouldShowUpdateBanner,
  updateDismissKey,
  writeDismissedUpdateVersion,
  type UpdateCheckResult,
  type UpdateStatusCopy,
} from '../../updaterUi';

export type UpdatePhase = 'idle' | 'checking' | 'installing' | 'installed';

export interface AppUpdaterController {
  available: boolean;
  phase: UpdatePhase;
  progressPct: number | null;
  result: UpdateCheckResult | null;
  error: string;
  status: UpdateStatusCopy;
  bannerVisible: boolean;
  busy: boolean;
  check: () => void;
  install: () => void;
  dismissBanner: () => void;
}

function errorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason || 'Update failed');
}

/**
 * Owns the app_check_update / app_install_update lifecycle for Settings.
 * Auto-checks once when Settings first becomes visible so an available update
 * surfaces as a dismissible banner without requiring a manual click.
 */
export function useAppUpdater({
  visible,
  fallbackVersion,
}: {
  visible: boolean;
  fallbackVersion?: string | null;
}): AppUpdaterController {
  const available = isTauri();
  const [phase, setPhase] = useState<UpdatePhase>('idle');
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [error, setError] = useState('');
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() => readDismissedUpdateVersion());
  const seqRef = useRef(0);
  const autoCheckedRef = useRef(false);
  const installingRef = useRef(false);

  const check = useCallback(async () => {
    const seq = ++seqRef.current;
    setError('');
    if (!available) {
      setResult({
        configured: false,
        updateAvailable: false,
        currentVersion: fallbackVersion ?? '',
        latestVersion: null,
        notes: 'Auto-updates are available in the KOVA desktop app.',
        pubDate: null,
      });
      setPhase('idle');
      return;
    }
    setPhase('checking');
    try {
      const raw = await invoke<unknown>('app_check_update');
      if (seq !== seqRef.current) return;
      const parsed = parseUpdateCheckResult(raw);
      if (!parsed) throw new Error('Unexpected response from app_check_update');
      setResult(parsed);
      setPhase('idle');
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(reason));
      setPhase('idle');
    }
  }, [available, fallbackVersion]);

  const install = useCallback(async () => {
    if (!available || installingRef.current) return;
    installingRef.current = true;
    const seq = ++seqRef.current;
    setError('');
    setProgressPct(null);
    setPhase('installing');
    try {
      const installed = await invoke<boolean>('app_install_update');
      if (seq !== seqRef.current) return;
      if (installed) {
        setProgressPct(100);
        setPhase('installed');
      } else {
        setResult((prev) => (prev ? { ...prev, updateAvailable: false, latestVersion: null } : prev));
        setPhase('idle');
      }
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(reason));
      setPhase('idle');
    } finally {
      installingRef.current = false;
    }
  }, [available]);

  useEffect(() => {
    if (!available || phase !== 'installing') return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listen<{ percent?: number; downloaded?: number; total?: number | null }>('updater:progress', (event) => {
      if (!active) return;
      const p = event.payload;
      if (typeof p?.percent === 'number' && Number.isFinite(p.percent)) {
        setProgressPct(Math.max(0, Math.min(100, Math.round(p.percent))));
      } else if (typeof p?.downloaded === 'number' && typeof p?.total === 'number' && p.total > 0) {
        setProgressPct(Math.max(0, Math.min(100, Math.round((p.downloaded / p.total) * 100))));
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [available, phase]);

  const dismissBanner = useCallback(() => {
    if (!result) return;
    const key = updateDismissKey(result);
    setDismissedVersion(key);
    writeDismissedUpdateVersion(key);
  }, [result]);

  useEffect(() => {
    if (!visible || autoCheckedRef.current) return;
    autoCheckedRef.current = true;
    void check();
  }, [visible, check]);

  const busy = phase === 'checking' || phase === 'installing';
  return {
    available,
    phase,
    progressPct,
    result,
    error,
    status: describeUpdateResult(result, fallbackVersion),
    bannerVisible: shouldShowUpdateBanner(result, dismissedVersion),
    busy,
    check: () => { void check(); },
    install: () => { void install(); },
    dismissBanner,
  };
}

export function UpdateBanner({ updater }: { updater: AppUpdaterController }) {
  if (!updater.bannerVisible || !updater.result) return null;
  const current = formatUpdateVersion(updater.result.currentVersion);
  const latest = formatUpdateVersion(updater.result.latestVersion);
  const installed = updater.phase === 'installed';

  return (
    <div className="sp-banner sp-banner--update" role="status" aria-live="polite" aria-label="Update available">
      <div className="sp-update-banner-copy">
        <strong>{latest ? `Update available: ${latest}` : 'Update available'}</strong>
        <span>
          {installed
            ? 'Update installed. Restart KOVA to finish.'
            : current
              ? `You're on ${current}. Install the update to finish upgrading.`
              : 'A newer version of KOVA is ready to install.'}
        </span>
        {updater.error && !installed && (
          <span className="sp-update-error" role="alert">{updater.error}</span>
        )}
      </div>
      <div className="sp-update-banner-actions">
        {!installed && (
          <button
            type="button"
            className="sp-btn sp-btn--primary"
            disabled={updater.busy}
            onClick={updater.install}
          >
            {updater.phase === 'installing'
              ? updater.progressPct !== null ? `Installing… ${updater.progressPct}%` : 'Installing…'
              : 'Install & restart'}
          </button>
        )}
        <button
          type="button"
          className="sp-btn sp-btn--quiet"
          onClick={updater.dismissBanner}
          aria-label="Dismiss update banner"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

export function UpdatesPanel({ updater }: { updater: AppUpdaterController }) {
  const { status, result, phase, error, available } = updater;
  const current = formatUpdateVersion(result?.currentVersion) || (available ? 'Unknown' : 'Browser preview');
  const installed = phase === 'installed';

  return (
    <section className="sp-sheet" aria-label="Software updates">
      <div className="sp-sheet-head">
        <div>
          <h2>Software updates</h2>
          <p>Check GitHub Releases for a newer KOVA build and install it without leaving Settings.</p>
        </div>
        <button
          type="button"
          className="sp-btn sp-btn--primary"
          disabled={updater.busy}
          onClick={updater.check}
        >
          {phase === 'checking' ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
      <div className="sp-update-body">
        <div className={`sp-update-status sp-update-status--${status.tone}`} role="status" aria-live="polite">
          <strong>{status.title}</strong>
          <p>{status.description}</p>
          <span className="sp-update-meta">
            Current version <span className="sp-mono">{current}</span>
            {result?.latestVersion && result.updateAvailable && (
              <> · Latest <span className="sp-mono">{formatUpdateVersion(result.latestVersion)}</span></>
            )}
            {!available && ' · Desktop app required for installs'}
          </span>
        </div>

        {result?.updateAvailable && result.notes && (
          <pre className="sp-update-notes" aria-label="Release notes">{result.notes}</pre>
        )}

        {installed && (
          <p className="sp-update-restart" role="status">
            Update installed. Restart KOVA to finish.
          </p>
        )}

        {error && (
          <p className="sp-update-error" role="alert">{error}</p>
        )}

        {result?.updateAvailable && !installed && (
          <div className="sp-update-actions">
            <button
              type="button"
              className="sp-btn sp-btn--primary"
              disabled={updater.busy}
              onClick={updater.install}
            >
              {phase === 'installing'
                ? updater.progressPct !== null ? `Installing… ${updater.progressPct}%` : 'Installing…'
                : 'Install & restart'}
            </button>
            <span className="sp-row-desc">The update downloads, verifies, and installs in the background.</span>
          </div>
        )}
      </div>
    </section>
  );
}
