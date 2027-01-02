import { useCallback, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { runtimeAttachCommand } from '../runtimeStatus';
import { useVisibilityPoll } from '../hooks/useVisibilityPoll';

type Runtime = {
  activeRuns: number;
  totalRuns: number;
  warmMcpSessions: number;
  eventBusSubscribers: number;
  sandbox: { backend: string; enforced: boolean; available: boolean };
};

export default function RuntimeStatus({ workspaceId }: { workspaceId?: string | null }) {
  const [port, setPort] = useState<number | null>(null);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [sessions, setSessions] = useState<{ id: string; title: string }[]>([]);
  const [session, setSession] = useState('');
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const refresh = useCallback(async () => {
    try {
      const status = await invoke<{ running: boolean; port: number }>('daemon_status');
      setPort(status.running ? status.port : null);
      if (!status.running) { setRuntime(null); setError(''); return; }
      const data = await invoke<Runtime>('daemon_runtime_status');
      setRuntime(data);
      setError('');
    } catch {
      setRuntime(null);
      setError('Could not load runtime status.');
      return false;
    }
  }, []);
  useVisibilityPoll(refresh, { intervalMs: 10000, maxBackoffMs: 60000 });
  useVisibilityPoll(async () => {
    if (!workspaceId) return;
    try {
      const rows = await invoke<{ id: string; title: string }[]>('engine_session_list', { workspaceId });
      setSessions(rows);
      setSession(current => rows.some(row => row.id === current) ? current : '');
    } catch { setSessions([]); return false; }
  }, { intervalMs: 30000, enabled: Boolean(workspaceId) });
  const command = runtimeAttachCommand(session);
  async function copy() {
    try { await navigator.clipboard.writeText(command); setCopyStatus('Copied'); }
    catch { setCopyStatus('Copy the command from the field.'); }
  }
  return <section className="kova-ops-panel" aria-labelledby="runtime-heading">
    <div className="kova-ops-head"><h2 id="runtime-heading">Runtime status</h2>
      <span>{port ? 'Running · port ' + port : 'Stopped'}</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {runtime && <p>{runtime.activeRuns} active · {runtime.totalRuns} total runs · {runtime.warmMcpSessions} warm MCP sessions · {runtime.eventBusSubscribers} event subscribers</p>}
    {runtime && <p>Sandbox · {runtime.sandbox.backend} · {runtime.sandbox.enforced ? 'Enforced' : runtime.sandbox.available ? 'Available, not enforced' : 'Unavailable'}</p>}
    {port && workspaceId && <div className="sp-control-inline">
      <select aria-label="Session to attach" value={session} onChange={event => { setSession(event.target.value); setCopyStatus(''); }}>
        <option value="">Select a workspace session</option>
        {sessions.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
      </select>
      {command && <><input aria-label="Attach command" readOnly value={command} />
        <button type="button" className="ops-btn ops-btn--sm" onClick={() => void copy()}>Copy command</button>
        <span role="status">{copyStatus}</span></>}
    </div>}
  </section>;
}
