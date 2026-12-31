import { getUsageAnalytics } from '../engineRuntimeIpc';
import { useEffect, useMemo, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { extractWorkspaceTasks, TASK_STATUSES, type TaskRecord, type TaskStatus } from '../tasks';
import { reportLabels, reportTasksForStatus, taskCounts, type ReportTask } from '../reportTasks';
import TaskParticleChart from './TaskParticleChart';
import { isPersonRecord } from '../comms';
import { isMeetingRecord } from '../meetings';
import { isUsageSummary } from '../overview';
import { formatUsdCost } from '../formatUsdCost';
import { Icon } from './work-icons';
import './workspace-report.css';

type ReportData = {
  tasks?: TaskRecord[];
  people?: number;
  meetings?: number;
  usage?: { turns: number; cost: number };
  cache?: { runs: number; cacheHitRatePct: number; cacheReadTokens: number; estimatedCacheSavingsUsd: number };
  errors: string[];
};

export default function Report({ workspaceId, previewTasks, onNavigate }: {
  workspaceId: string | null; previewTasks: ReportTask[] | null; onNavigate: (page: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<{ id: string; data: ReportData } | null>(null);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<TaskStatus | 'all' | null>(null);
  const available = isTauri();
  useEffect(() => {
    if (!available || !workspaceId) return;
    let active = true;
    const id = workspaceId;
    const data: ReportData = { errors: [] };
    const load = async (name: string, read: () => Promise<void>) => {
      try { await read(); } catch (error) { data.errors.push(name + ': ' + String(error)); }
    };
    void Promise.all([
      load('Tasks', async () => { data.tasks = extractWorkspaceTasks(await invoke('hive_read_tasks'), id); }),
      load('People', async () => {
        const raw = await invoke<unknown>('people_list', { workspaceId: id });
        if (!Array.isArray(raw)) throw new Error('Invalid response');
        data.people = raw.filter(isPersonRecord).filter(person => person.workspaceId === id).length;
      }),
      load('Meetings', async () => {
        const raw = await invoke<unknown>('meetings_list', { workspaceId: id });
        if (!Array.isArray(raw)) throw new Error('Invalid response');
        data.meetings = raw.filter(isMeetingRecord).filter(meeting => meeting.workspaceId === id).length;
      }),
      load('Prompt cache', async () => {
        const raw = await getUsageAnalytics(id, 30);
        const totals = raw.totals as ReportData['cache'];
        if (raw.workspaceId !== id || !totals || ![totals.runs, totals.cacheHitRatePct, totals.cacheReadTokens,
          totals.estimatedCacheSavingsUsd].every(n => Number.isFinite(n) && n >= 0)) throw new Error('Invalid response');
        data.cache = totals;
      }),
      load('Agent usage', async () => {
        const raw = await invoke<unknown>('usage_summary', { workspaceId: id });
        if (!isUsageSummary(raw) || raw.workspaceId !== id) throw new Error('Invalid response');
        data.usage = { turns: raw.turns, cost: raw.totalCostUsd };
      }),
    ]).then(() => { if (active) setSnapshot({ id, data }); });
    return () => { active = false; };
  }, [available, workspaceId, revision]);

  const data = snapshot?.id === workspaceId ? snapshot.data : null;
  const loading = Boolean(available && workspaceId && !data);
  const tasks = available ? data?.tasks : previewTasks ?? undefined;
  const counts = useMemo(() => taskCounts(tasks ?? []), [tasks]);
  const listStatus = selected ?? 'review';
  const listHeading = listStatus === 'all' ? 'All tasks' : listStatus === 'review' ? 'Ready for review' : reportLabels[listStatus];
  const visibleTasks = tasks && reportTasksForStatus(tasks, listStatus);
  return <main className="report-screen astra-report">
    <header className="report-header">
      <div className="astra-report-title">
        <h1>Workspace report</h1>
        {!available && <span title="Sample tasks from the task board">Preview tasks</span>}
      </div>
      <div className="astra-report-controls">
        {tasks && <select aria-label="Filter report task list" value={listStatus}
          onChange={event => setSelected(event.target.value as TaskStatus | 'all')}>
          <option value="all">All tasks</option>
          {TASK_STATUSES.map(status => <option key={status} value={status}>
            {status === 'review' ? 'Ready for review' : reportLabels[status]}
          </option>)}
        </select>}
        {available && workspaceId && <button onClick={() => { setSnapshot(null); setRevision(value => value + 1); }}>Refresh</button>}
      </div>
    </header>
    {available && (!workspaceId ? <p className="report-note" role="status">Connect a workspace in the desktop app to load the report. <button onClick={() => onNavigate('Workspace settings')}>Workspace settings</button></p>
      : !data && <p role="status">Loading report…</p>)}
    {!!data?.errors.length && <div className="report-note" role="alert">
      {data.errors.map(error => <p key={error}>{error}</p>)}
      <button type="button" onClick={() => { setSnapshot(null); setRevision(value => value + 1); }}>Retry report</button>
    </div>}
    <section className="report-task-section" aria-label="Task distribution">
      {tasks ? <div className="astra-report-distribution">
        <div className="astra-report-total">
          <strong>{tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}</strong>
          <span>{counts[TASK_STATUSES.indexOf('done')]} complete</span>
        </div>
        <TaskParticleChart counts={counts} selected={selected === 'all' ? null : selected} onSelect={setSelected} />
      </div> : <p role="status">{loading ? 'Loading tasks…' : 'Task data unavailable'}</p>}
    </section>
    <section className="astra-report-review" aria-labelledby="report-review-heading">
      <div className="report-section-head">
        <h2 id="report-review-heading" aria-live="polite">{listHeading}</h2>
        <button type="button" onClick={() => onNavigate('Tasks')}>Open Tasks ›</button>
      </div>
      {visibleTasks && (visibleTasks.length ? <ul>
        {visibleTasks.map(task => <li key={task.id}>
          <Icon name="file-text" size={20} /><span>{task.title}</span><span>{task.assignee.name}</span>
        </li>)}
      </ul> : <p role="status">{listStatus === 'review' ? 'No tasks ready for review.' : 'No matching tasks.'}</p>)}
    </section>
    <div className="report-functions">
      <section className="report-section"><div className="report-section-head"><h2>Agents</h2><button onClick={() => onNavigate('AI Team')}>Open AI Team ›</button></div>
        <p>{data?.usage ? `${data.usage.turns} recorded turns · ${formatUsdCost(data.usage.cost)}` : loading ? 'Loading usage…' : 'Usage unavailable'}</p>
        {data?.cache && <details>
          <summary>Prompt cache · 30 days</summary>
          <p>{data.cache.runs ? `${data.cache.cacheHitRatePct}% hit rate · ${data.cache.cacheReadTokens.toLocaleString()} tokens reused · ${formatUsdCost(data.cache.estimatedCacheSavingsUsd)} estimated savings` : 'No recorded runs in this period.'}</p>
        </details>}
        <button onClick={() => onNavigate('Evals')}>Evaluations ›</button>
      </section>
      <section className="report-section"><div className="report-section-head"><h2>Meetings</h2><button onClick={() => onNavigate('Meetings')}>Open Meetings ›</button></div><p>{data?.meetings !== undefined ? `${data.meetings} saved meetings` : loading ? 'Loading…' : '— saved meetings'}</p></section>
      <section className="report-section"><div className="report-section-head"><h2>People</h2><button onClick={() => onNavigate('Connected')}>Open Connected ›</button></div><p>{data?.people !== undefined ? `${data.people} contacts` : loading ? 'Loading…' : '— contacts'}</p></section>
      <section className="report-section"><div className="report-section-head"><h2>System</h2><button onClick={() => onNavigate('Live dashboard')}>Live dashboard ›</button></div><p>Events, leases and handoffs</p><button onClick={() => onNavigate('Diagnostics')}>Diagnostics ›</button></section>
    </div>
  </main>;
}
