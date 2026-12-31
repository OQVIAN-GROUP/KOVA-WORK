import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

export function SubagentSummary({ output }: {output: string}) {
  try {
    const packet = JSON.parse(output);
    const item = packet.result ?? packet;
    const changes = item.worktreeChanges;
    if (!item.worktreePath && !changes && !item.task && !item.summary && !item.jobId) return null;
    return <div className="subagent-summary">
      <strong>{item.worktreePath || changes ? 'Isolated worktree' : 'Read-only'}</strong>
      {typeof item.branch === 'string' && <code>{item.branch}</code>}
      {typeof item.worktreePath === 'string' && <small>{item.worktreePath}</small>}
      {Array.isArray(changes?.changedFiles) && <span>{changes.changedFiles.length} changed files</span>}
      {item.worktreeCleanedUp === true && <span>Clean worktree removed</span>}
      {(item.worktreeCleanedUp === false || changes?.preserved) && <span>Worktree preserved</span>}
      {typeof changes?.diffStat === 'string' && changes.diffStat && <pre>{changes.diffStat}</pre>}
      {typeof item.summary === 'string' && <p>{item.summary}</p>}
    </div>;
  } catch { return null; }
}

export function BackgroundSummary({ workspaceId, jobId, task, status }: {
  workspaceId: string; jobId: string; task: string; status: string;
}) {
  const [output,setOutput] = useState('');
  const [error,setError] = useState('');
  return <details onToggle={event => {
    if (!event.currentTarget.open || output || status === 'running') return;
    setError('');
    void invoke<{result?: unknown; error?: string}>('background_subagents', {workspaceId, jobId})
      .then(data => data.result ? setOutput(JSON.stringify(data.result)) : setError(data.error || 'Summary unavailable.'))
      .catch(() => setError('Could not load summary.'));
  }}>
    <summary>{task}</summary>
    {status === 'running' ? 'Working…' : output ? <SubagentSummary output={output}/> : error || 'Loading summary…'}
  </details>;
}
