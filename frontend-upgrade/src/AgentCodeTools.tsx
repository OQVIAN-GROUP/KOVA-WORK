import { useEffect, useRef, useState } from 'react';
import {
  getRepoOverview, getRepoGitSummary, getModelProfile, previewSandboxCommand,
  getWorktreeSubagentDiff, listWorktreeSubagents, mergeWorktreeSubagent,
  cleanupWorktreeSubagent, startWorktreeSubagentBatch, searchCodebaseRanked,
  queryCodeSymbols, type WorktreeSubagentStatus, type WorktreeDiffSummary,
  type RankedCodeHit, type CodeSymbol,
} from './engineRuntimeIpc';
import { subagentPrompts } from './agentCodeToolsLogic';
import { PREVIEW_PROVIDERS } from './providersCatalog';
import './agent-code-tools.css';

export default function AgentCodeTools({ repoCwd, workspaceId, provider, model, onClose }: {
  repoCwd: string; workspaceId: string; provider: string; model: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<'search' | 'agents' | 'overview'>('search');
  const [overview, setOverview] = useState<string[][]>([]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [hits, setHits] = useState<RankedCodeHit[]>([]);
  const [symbols, setSymbols] = useState<CodeSymbol[]>([]);
  const [agents, setAgents] = useState<WorktreeSubagentStatus[]>([]);
  const [diff, setDiff] = useState<WorktreeDiffSummary | null>(null);
  const [prompts, setPrompts] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<{ action: 'merge' | 'cleanup'; agent: WorktreeSubagentStatus } | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  async function perform(action: () => Promise<void>) {
    if (busy || !repoCwd) return;
    setBusy(true);
    setNotice('');
    setFailed(false);
    try { await action(); }
    catch (error) { setFailed(true); setNotice(String(error)); }
    finally { setBusy(false); }
  }
  async function refresh() { setAgents(await listWorktreeSubagents(repoCwd)); }
  function inspect() {
    setTab('overview');
    void perform(async () => {
      const [repo, git, profile, sandbox] = await Promise.all([
        getRepoOverview(repoCwd), getRepoGitSummary(repoCwd), getModelProfile(provider, model),
        previewSandboxCommand('git', ['status'], repoCwd),
      ]);
      setOverview([
        ['Stack', repo.stack || 'Unknown'],
        ['Git', git.isGitRepo ? `${git.branch} · ${git.staged} staged · ${git.unstaged} unstaged · ${git.untracked} untracked` : 'No branch detected'],
        ['Instructions', repo.instructionFiles.join(', ') || 'None at root'],
        ['Scripts', repo.npmScripts.join(', ') || 'None'],
        ['Model', `${model || provider} · ${profile.family} · up to ${profile.maxToolsPerTurn} tools per turn`],
        ['Sandbox preview for git status', `${sandbox.mode} · ${sandbox.backend} · ${sandbox.enforced ? 'enforced' : 'not enforced'} · network ${sandbox.allowNetwork ? 'allowed' : 'restricted'}`],
      ]);
    });
  }
  function search() {
    void perform(async () => {
      const [ranked, found] = await Promise.all([
        query.trim() ? searchCodebaseRanked(repoCwd, query.trim(), 30) : Promise.resolve([]),
        queryCodeSymbols(repoCwd, query.trim() || undefined, filter.trim() || undefined, 50),
      ]);
      setHits(ranked); setSymbols(found);
      setNotice('Search complete.');
    });
  }
  function start() {
    const tasks = subagentPrompts(prompts);
    if (!tasks.length || tasks.length > 4) return;
    void perform(async () => {
      const result = await startWorktreeSubagentBatch({
        workspaceId, provider, model: model.trim(), repoCwd,
        secretName: PREVIEW_PROVIDERS.find(p => p.id === provider)?.secretName ?? undefined,
        slices: tasks.map(prompt => ({ taskId: crypto.randomUUID(), prompt })),
      });
      setNotice(`Started ${result.started.length} subagents.` + result.errors.map(e => ` ${e.taskId}: ${e.error}`).join(''));
      setFailed(result.errors.length > 0);
      setPrompts('');
      await refresh();
    });
  }
  function apply() {
    if (!confirm) return;
    const { action, agent } = confirm;
    setConfirm(null);
    void perform(async () => {
      if (action === 'merge') {
        const result = await mergeWorktreeSubagent(repoCwd, agent.branch);
        setNotice(result.output || (result.merged ? 'Branch merged.' : 'Branch was not merged.'));
        setFailed(!result.merged);
      } else {
        const result = await cleanupWorktreeSubagent(agent.taskId, repoCwd);
        setNotice(result.removed ? 'Worktree removed.' : 'Worktree was not removed.');
      }
      setDiff(null);
      await refresh();
    });
  }
  return <dialog ref={dialog} className="agent-code-tools" onCancel={onClose} aria-labelledby="agent-tools-title">
    <header><h2 id="agent-tools-title">Repository tools</h2><button type="button" onClick={onClose}>Close</button></header>
    <p>Repository <code>{repoCwd || 'No trusted repository selected'}</code></p>
    <nav aria-label="Repository tools">
      <button type="button" aria-pressed={tab === 'search'} onClick={() => setTab('search')}>Code search</button>
      <button type="button" aria-pressed={tab === 'agents'} onClick={() => { setTab('agents'); void perform(refresh); }}>Worktree subagents</button>
      <button type="button" aria-pressed={tab === 'overview'} disabled={busy || !repoCwd} onClick={inspect}>Overview</button>
    </nav>
    {tab === 'overview' ? <dl>{overview.map(([key, value]) =>
      <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl> : tab === 'search' ? <form onSubmit={e => { e.preventDefault(); search(); }}>
      <label>Search query <input value={query} onChange={e => setQuery(e.target.value)} /></label>
      <label>Symbol file filter <input value={filter} onChange={e => setFilter(e.target.value)} /></label>
      <button disabled={busy || !repoCwd || (!query.trim() && !filter.trim())}>Search</button>
      <h3>Ranked matches</h3>
      <ul>{hits.map((hit, i) => <li key={i}><code>{hit.file}:{hit.line}</code> · {hit.score.toFixed(2)}<pre>{hit.snippet}</pre></li>)}</ul>
      <h3>Symbols</h3>
      <ul>{symbols.map((symbol, i) => <li key={i}><code>{symbol.file}:{symbol.line}</code> · {symbol.kind} {symbol.signature || symbol.name}</li>)}</ul>
    </form> : <section>
      <form onSubmit={e => { e.preventDefault(); start(); }}>
        <label>Task prompts, one per line (1–4)<textarea value={prompts} onChange={e => setPrompts(e.target.value)} /></label>
        <button disabled={busy || !repoCwd || !model.trim() || !prompts.trim() || subagentPrompts(prompts).length > 4}>Start subagents</button>
      </form>
      <button type="button" disabled={busy || !repoCwd} onClick={() => void perform(refresh)}>Refresh worktrees</button>
      <ul>{agents.map(agent => <li key={agent.taskId}>
        <strong>{agent.branch}</strong> · {agent.dirtyFiles} changed files
        <p><code>{agent.path}</code></p>
        <button type="button" disabled={busy} onClick={() => void perform(async () => setDiff(await getWorktreeSubagentDiff(agent.path)))}>View diff</button>
        <button type="button" disabled={busy || !agent.branch.startsWith('ox/')} onClick={() => setConfirm({ action: 'merge', agent })}>Merge</button>
        <button type="button" disabled={busy} onClick={() => setConfirm({ action: 'cleanup', agent })}>Remove</button>
      </li>)}</ul>
      {diff && <section><h3>Diff · {diff.branch}</h3><p>{diff.changedFiles.join(', ')}</p><pre>{diff.diffStat}</pre><pre>{diff.diff}</pre></section>}
      {confirm && <div role="alert">
        <p>{confirm.action === 'merge' ? 'Merge' : 'Remove'} {confirm.agent.branch}?</p>
        <button type="button" onClick={() => setConfirm(null)}>Cancel</button>
        <button type="button" onClick={apply}>Confirm</button>
      </div>}
    </section>}
    {notice && <p role={failed ? 'alert' : 'status'}>{notice}</p>}
  </dialog>;
}
