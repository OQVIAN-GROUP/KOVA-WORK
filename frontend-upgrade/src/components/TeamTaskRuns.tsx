import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { taskStatusLabel, type TaskRecord } from '../tasks';
import { canStartTeamTask } from '../teamTaskRun';

type TeamRun = {
  taskId: string;
  agentId: string;
  sessionId: string | null;
  status: string;
  approval: { callId: string; summary: string; preview: string } | null;
};

export default function TeamTaskRuns({ workspaceId, agentId, tasks }: {
  workspaceId: string;
  agentId: string;
  tasks: TaskRecord[];
}) {
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const [repos, setRepos] = useState<string[]>([]);
  const [repo, setRepo] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    setRepo('');
    setRepos([]);
    setRuns([]);
    setError('');
    void invoke<string[]>('harness_trusted_repos_list').then(
      list => { if (live) setRepos(list); },
      reason => { if (live) setError(String(reason)); },
    );
    return () => { live = false; };
  }, [workspaceId]);

  useEffect(() => {
    let live = true;
    let pending = false;
    const poll = () => {
      if (pending) return;
      pending = true;
      void invoke<TeamRun[]>('ai_team_task_list', { workspaceId }).then(
        rows => { if (live) setRuns(rows); },
        reason => { if (live) setError(String(reason)); },
      ).finally(() => { pending = false; });
    };
    poll();
    const timer = window.setInterval(poll, 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [workspaceId, revision]);

  async function action(command: string, args: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await invoke(command, { workspaceId, ...args });
      setRevision(n => n + 1);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <div>
    {tasks.length > 0 && <label className="ox-field">
      Trusted project for task runs
      <select value={repo} onChange={event => setRepo(event.target.value)} disabled={busy}>
        <option value="">Select a trusted project</option>
        {repos.map(path => <option key={path} value={path}>{path}</option>)}
      </select>
      {!repos.length && <small>Add a trusted project in Settings before starting a run.</small>}
    </label>}
    {error && <p role="alert" className="ox-field-error">{error}</p>}
    <ul className="ox-agent-tasks">
      {tasks.map(task => {
        const run = runs.find(row => row.taskId === task.id);
        const active = run && ['starting', 'running', 'awaiting_approval', 'cancelling'].includes(run.status);
        return <li key={task.id} className="ox-agent-task">
          <div>
            <strong>{task.title}</strong>
            <p>{task.area} · {task.description}</p>
            <span className={`ox-status-chip ox-status-chip--${task.status}`}>{taskStatusLabel(task.status)}</span>
            {run && <p role="status">Run · {run.status.replaceAll('_', ' ')}
              {run.agentId !== agentId && <> · Previous agent {run.agentId}</>}
              {run.sessionId && <> · Session {run.sessionId}</>}</p>}
            {run?.approval && run.status === 'awaiting_approval' && <div>
              <p>{run.approval.summary}</p>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{run.approval.preview}</pre>
              {[true, false].map(approve => <button key={String(approve)} type="button" className="ox-btn ox-btn--outline"
                disabled={busy} onClick={() => void action('ai_team_task_approve', { taskId: task.id, callId: run.approval!.callId, approve })}>
                {approve ? 'Approve once' : 'Deny'}
              </button>)}
            </div>}
          </div>
          {active
            ? <button type="button" className="ox-btn ox-btn--outline" disabled={busy || run.status === 'cancelling'}
                onClick={() => void action('ai_team_task_cancel', { taskId: task.id })}>Cancel run</button>
            : canStartTeamTask(run?.status) && task.status !== 'done' &&
              <button type="button" className="ox-btn ox-btn--outline" disabled={busy || !repo}
                onClick={() => void action('ai_team_task_start', { taskId: task.id, agentId, repoCwd: repo })}>Start task</button>}
        </li>;
      })}
    </ul>
  </div>;
}
