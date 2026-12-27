import { useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listBgProcs, stopAllBgProcs, type BgProcSummary } from '../engineRuntimeIpc';
import {
  bgProcStatusTone,
  countRunningBgProcs,
  formatBgUptime,
  normalizeBgProcs,
} from '../bgProcessLogic';
import { useVisibilityPoll } from '../hooks/useVisibilityPoll';
import './bg-processes.css';

type Props = {
  variant: 'sidebar' | 'rail';
  active?: boolean;
};

const BG_PROC_POLL_MS = 4000;

function errorText(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || fallback;
}

/** Compact footer indicator + flat matte popover for running background dev servers. */
export default function BgProcessIndicator({ variant, active = true }: Props) {
  const available = isTauri();
  const enabled = available && active;
  const [procs, setProcs] = useState<BgProcSummary[]>([]);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (enabled) return;
    setProcs([]);
    setOpen(false);
    setStopping(false);
    setError('');
  }, [enabled]);

  const refresh = async (): Promise<boolean> => {
    if (!available) {
      setProcs([]);
      return true;
    }
    try {
      const list = await listBgProcs();
      setProcs(normalizeBgProcs(list));
      setError('');
      return true;
    } catch (reason) {
      setProcs([]);
      setError(errorText(reason, 'Unable to read background processes'));
      return false;
    }
  };

  useVisibilityPoll(
    async () => (enabled ? refresh() : true),
    { intervalMs: BG_PROC_POLL_MS, maxBackoffMs: 30_000, enabled },
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  async function handleStopAll() {
    if (stopping || !available) return;
    setStopping(true);
    setError('');
    try {
      await stopAllBgProcs();
      setProcs([]);
      setOpen(false);
    } catch (reason) {
      await refresh();
      setError(errorText(reason, 'Failed to stop background processes'));
    } finally {
      setStopping(false);
    }
  }

  const running = countRunningBgProcs(procs);
  if (!enabled || running < 1) return null;

  const label = `${running} background process${running === 1 ? '' : 'es'} running`;

  return (
    <div className={`bg-proc bg-proc--${variant}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="bg-proc-badge"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={`${label}. Click to view.`}
        onClick={() => setOpen(value => !value)}
      >
        <span className="bg-proc-dot" aria-hidden="true" />
        <span className="bg-proc-count">
          {variant === 'rail' ? running : `${running} bg`}
        </span>
      </button>
      {open && (
        <div className="bg-proc-popover" role="dialog" aria-label="Background processes">
          <div className="bg-proc-head">
            <span className="bg-proc-title">Background processes</span>
            <span className="bg-proc-meta">{running} running</span>
          </div>
          <ul className="bg-proc-list">
            {procs.map(proc => (
              <li
                key={proc.id}
                className="bg-proc-item"
                data-status={bgProcStatusTone(proc.status)}
              >
                <div className="bg-proc-item-head">
                  <span className="bg-proc-id">{proc.id}</span>
                  <span className="bg-proc-status" title={proc.status}>{proc.status}</span>
                  <span className="bg-proc-uptime">{formatBgUptime(proc.uptimeSecs)}</span>
                </div>
                {proc.lastLine && (
                  <code className="bg-proc-last" title={proc.lastLine}>{proc.lastLine}</code>
                )}
              </li>
            ))}
          </ul>
          <div className="bg-proc-foot">
            {error && <span className="bg-proc-error" role="alert">{error}</span>}
            <button
              type="button"
              className="bg-proc-stop"
              disabled={stopping || procs.length === 0}
              onClick={() => void handleStopAll()}
            >
              {stopping ? 'Stopping…' : 'Stop all'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
