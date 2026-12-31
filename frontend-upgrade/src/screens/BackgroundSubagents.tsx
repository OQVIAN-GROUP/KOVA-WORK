import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useVisibilityPoll } from '../hooks/useVisibilityPoll';

type Job = { jobId: string; task: string; status: string; elapsedMs: number };

export default function BackgroundSubagents({ workspaceId }: { workspaceId: string }) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function refresh(cancelId?: string) {
    if (busy) return;
    setBusy(true);
    try {
      const cancelled = !cancelId || await invoke<boolean>('background_subagent_cancel', { workspaceId, jobId: cancelId });
      const result = await invoke<{ jobs: Job[] }>('background_subagents', { workspaceId });
      setJobs(result.jobs);
      setError(cancelled ? '' : 'This job is no longer running.');
    } catch {
      setError(cancelId ? 'Could not confirm cancellation. Refresh the job list.' : 'Could not load background subagents.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  useVisibilityPoll(() => refresh(), { intervalMs: 5000, maxBackoffMs: 30000 });
  return <section className="kova-ops-panel" aria-labelledby="background-agents">
    <div className="kova-ops-head">
      <h2 id="background-agents">Background subagents</h2>
      <button type="button" className="ops-btn ops-btn--sm" disabled={busy} onClick={() => void refresh()}>Refresh</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {jobs?.length ? <div className="kova-ops-grid">{jobs.map(job =>
      <article className="kova-ops-card" key={job.jobId}>
        <div className="kova-ops-card-head">
          <strong style={{ overflowWrap: 'anywhere' }}>{job.task}</strong>
          <span className="kova-ops-badge">{job.status}</span>
        </div>
        <div className="kova-ops-meta">
          <span>{Math.round(job.elapsedMs / 1000)}s</span>
          {job.status === 'running' && <button type="button" className="ops-btn ops-btn--sm"
            disabled={busy} onClick={() => void refresh(job.jobId)} aria-label={`Cancel ${job.task}`}>Cancel</button>}
        </div>
      </article>)}</div>
      : !error && <p>{jobs ? 'No background jobs in this workspace.' : 'Loading background jobs…'}</p>}
  </section>;
}
