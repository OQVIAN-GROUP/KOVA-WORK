import CheckpointRestoreDialog from '../CheckpointRestoreDialog';
import { useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { CHECKPOINT_LIST_LIMIT, capList, parseCheckpointList } from '../stressLimits';
import {
  CHECKPOINT_DIFF_FILE_LIMIT,
  formatReplayEvent,
  parseCheckpointDiff,
  parseGitDiffSummary,
  parseReplayDocument,
  validateReplayEventText,
} from '../gitReplay';
import type { CheckpointDiff, GitDiffSummary, ReplayDocument } from '../gitReplay';
import { pruneCheckpoints } from '../engineRuntimeIpc';
import { checkpointSearchArgs, isProtectedCheckpoint } from '../checkpointSearch';
import './diagnostics.css';
import './ops.css';
import './ops-v1.css';
import { Icon } from './work-icons';
import OpsPreviewGrid from './OpsPreviewGrid';

type Checkpoint = { id: string; commit: string; label: string; createdAt: number };
export default function Checkpoints() {
  const [path, setPath] = useState('');
  const [loadedPath, setLoadedPath] = useState('');
  const [label, setLabel] = useState('');
  const [items, setItems] = useState<Checkpoint[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pruneKeep, setPruneKeep] = useState('20');
  const [pruning, setPruning] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [diff, setDiff] = useState<CheckpointDiff | null>(null);
  const [diffError, setDiffError] = useState('');
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffLoadingId, setDiffLoadingId] = useState<string | null>(null);
  const [worktreeCwd, setWorktreeCwd] = useState('');
  const [summary, setSummary] = useState<GitDiffSummary | null>(null);
  const [summaryError, setSummaryError] = useState('');
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [replay, setReplay] = useState<ReplayDocument | null>(null);
  const [replayEvent, setReplayEvent] = useState('');
  const [replayError, setReplayError] = useState('');
  const [replayNotice, setReplayNotice] = useState('');
  const [replayBusy, setReplayBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCommitPrefix, setSearchCommitPrefix] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const available = isTauri();
  const repoCwd = path.trim();
  async function run(action: 'list' | 'save' | 'restore', id?: string) {
    if (!available || !(action === 'restore' ? loadedPath : repoCwd) || busy || pruning) return;
    setBusy(true);
    setMessage('');
    setFailed(false);
    let completed = false;
    try {
      if (action === 'save') await invoke('checkpoint_save', { repoCwd, label: label.trim() || null });
      if (action === 'restore') await invoke('checkpoint_restore', { repoCwd: loadedPath, id });
      completed = action !== 'list';
      const target = action === 'restore' ? loadedPath : repoCwd;
      const raw = await invoke<unknown>('checkpoint_list', { repoCwd: target });
      const bounded = capList(parseCheckpointList(raw), CHECKPOINT_LIST_LIMIT);
      setItems(bounded.items as Checkpoint[]);
      setTotal(bounded.total);
      setLoadedPath(target);
      setMessage(action === 'save' ? 'Checkpoint saved.' : action === 'restore' ? 'Checkpoint files applied. Review the working tree and staging area.' : 'Checkpoints loaded.');
    } catch (error) {
      setFailed(true);
      if (action === 'list') {
        setItems([]);
        setTotal(0);
        setLoadedPath('');
      }
      setMessage(completed ? `Operation completed, but the checkpoint list could not be refreshed: ${String(error)}` : `Checkpoint operation failed: ${String(error)}`);
    } finally { setBusy(false); }
  }
  async function runSearch() {
    if (!available || !loadedPath || searchBusy) return;
    setSearchBusy(true);
    setMessage('');
    setFailed(false);
    const filters = Boolean(searchQuery.trim() || searchCommitPrefix.trim());
    try {
      let raw: unknown;
      if (filters) {
        const args = checkpointSearchArgs(searchQuery, searchCommitPrefix, loadedPath);
        raw = await invoke<unknown>('checkpoint_search', { query: args.query, commitPrefix: args.commitPrefix, repoCwd: args.repoCwd });
      } else {
        raw = await invoke<unknown>('checkpoint_list', { repoCwd: loadedPath });
      }
      const bounded = capList(parseCheckpointList(raw), CHECKPOINT_LIST_LIMIT);
      setItems(bounded.items as Checkpoint[]);
      setTotal(bounded.total);
      setLoadedPath(loadedPath);
      setMessage(filters ? `Search returned ${bounded.items.length} checkpoint${bounded.items.length === 1 ? '' : 's'}.` : 'Checkpoints loaded.');
    } catch (error) {
      setFailed(true);
      setMessage(`Checkpoint search failed: ${String(error)}`);
      setItems([]);
      setTotal(0);
    } finally {
      setSearchBusy(false);
    }
  }
  async function clearSearch() {
    if (!available || !loadedPath || searchBusy) return;
    setSearchQuery('');
    setSearchCommitPrefix('');
    setSearchBusy(true);
    setFailed(false);
    setMessage('');
    try {
      const raw = await invoke<unknown>('checkpoint_list', { repoCwd: loadedPath });
      const bounded = capList(parseCheckpointList(raw), CHECKPOINT_LIST_LIMIT);
      setItems(bounded.items as Checkpoint[]);
      setTotal(bounded.total);
      setMessage('Checkpoints loaded.');
    } catch (error) {
      setFailed(true);
      setMessage(`Checkpoint search failed: ${String(error)}`);
      setItems([]);
      setTotal(0);
    } finally {
      setSearchBusy(false);
    }
  }
  async function pruneOldCheckpoints() {
    if (!available || !repoCwd || busy || pruning) return;
    const rawKeep = Number(pruneKeep);
    const keep = Number.isFinite(rawKeep) ? Math.max(1, Math.min(200, Math.round(rawKeep))) : 20;
    if (!window.confirm(`Permanently prune older checkpoints in ${repoCwd}, keeping the newest ${keep}?`)) return;
    setPruning(true);
    setMessage('');
    setFailed(false);
    let completed = false;
    try {
      const result = await pruneCheckpoints(keep, repoCwd);
      completed = true;
      const raw = await invoke<unknown>('checkpoint_list', { repoCwd });
      const bounded = capList(parseCheckpointList(raw), CHECKPOINT_LIST_LIMIT);
      setItems(bounded.items as Checkpoint[]);
      setTotal(bounded.total);
      setLoadedPath(repoCwd);
      setMessage(`Pruned ${result.pruned} old checkpoint${result.pruned === 1 ? '' : 's'}; kept the newest ${result.kept}.`);
    } catch (error) {
      setFailed(true);
      setMessage(completed ? `Prune completed, but the checkpoint list could not be refreshed: ${String(error)}` : `Prune failed: ${String(error)}`);
    } finally {
      setPruning(false);
    }
  }
  function requestRestore(id: string) {
    if (busy) return;
    setConfirmId(id);
  }
  function cancelRestore() {
    if (busy) return;
    setConfirmId(null);
  }
  async function confirmRestore() {
    if (!confirmId) return;
    const id = confirmId;
    setConfirmId(null);
    await run('restore', id);
  }
  async function loadCheckpointDiff(id: string) {
    if (!available || !loadedPath || diffBusy) return;
    setDiffBusy(true);
    setDiffLoadingId(id);
    setDiffError('');
    try {
      const raw = await invoke<unknown>('checkpoint_diff', { id, repoCwd: loadedPath });
      setDiff(parseCheckpointDiff(raw, CHECKPOINT_DIFF_FILE_LIMIT));
    } catch (error) {
      setDiff(null);
      setDiffError(`Could not load checkpoint diff: ${String(error)}`);
    } finally {
      setDiffBusy(false);
      setDiffLoadingId(null);
    }
  }
  async function loadWorktreeDiff() {
    if (!available || summaryBusy) return;
    setSummaryBusy(true);
    setSummaryError('');
    try {
      const cwd = worktreeCwd.trim();
      const raw = await invoke<unknown>('git_diff_summary', cwd ? { cwd } : {});
      setSummary(parseGitDiffSummary(raw));
    } catch (error) {
      setSummary(null);
      setSummaryError(`Could not load working tree diff: ${String(error)}`);
    } finally {
      setSummaryBusy(false);
    }
  }
  async function loadReplay() {
    if (!available || replayBusy) return;
    setReplayBusy(true);
    setReplayError('');
    setReplayNotice('');
    try {
      const raw = await invoke<unknown>('replay_read');
      setReplay(parseReplayDocument(raw));
      setReplayNotice('Replay timeline loaded.');
    } catch (error) {
      setReplay(null);
      setReplayError(`Could not load replay timeline: ${String(error)}`);
    } finally {
      setReplayBusy(false);
    }
  }
  async function appendReplay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || replayBusy) return;
    setReplayError('');
    setReplayNotice('');
    let cleanEvent: unknown;
    try {
      cleanEvent = validateReplayEventText(replayEvent);
    } catch (error) {
      setReplayError(String(error));
      return;
    }
    setReplayBusy(true);
    try {
      const raw = await invoke<unknown>('replay_append', { event: cleanEvent });
      const parsed = parseReplayDocument(raw);
      setReplay(parsed);
      setReplayEvent('');
      setReplayNotice(`Replay event appended. Timeline keeps the newest ${parsed.events.length} of ${parsed.total} event${parsed.total === 1 ? '' : 's'}.`);
    } catch (error) {
      setReplayError(`Could not append replay event: ${String(error)}`);
    } finally {
      setReplayBusy(false);
    }
  }
  return <main className="kova-diagnostics kova-ops ops-v1">
    <header>
      <div>
        <span className="ops-eyebrow">Operations · Checkpoints</span>
        <h1>Checkpoints</h1>
        <p>Save and restore tracked repository changes stored safely in Git refs.</p>
      </div>
      <button type="button" className="ops-btn" disabled={!available || !repoCwd || busy || pruning} onClick={() => run('list')}>
        <Icon name="activity" size={15} />
        Refresh
      </button>
    </header>
    {!available ? <OpsPreviewGrid
      message="Open the Tauri desktop app to save, inspect, diff, and restore Git-backed checkpoints."
      note="Snapshots include tracked changes only. Restoring resets the index to the snapshot, removes tracked files added since the snapshot, and aborts on untracked or ignored file collisions. HEAD is left intact. Review the working tree afterwards."
      capabilities={[
        { icon: 'check-circle', title: 'Save snapshot', description: 'Record tracked working-tree changes with an optional label without moving HEAD.', command: 'checkpoint_save' },
        { icon: 'list', title: 'List checkpoints', description: 'Browse saved repository snapshots ordered newest first from Git refs.', command: 'checkpoint_list' },
        { icon: 'file-text', title: 'Inspect diffs', description: 'Review tracked file changes cleanly before applying a rollback snapshot.', command: 'checkpoint_diff' },
        { icon: 'branch', title: 'Safe restore', description: 'Restore tracked files with collision guards and confirmation prompt.', command: 'checkpoint_restore' },
      ]}
    /> : <>
      <div className="ops-info-banner">
        <Icon name="shield" size={14} strokeWidth={1.7} />
        <p>Snapshots include tracked changes only. Restoring resets the index to the snapshot, removes tracked files added since the snapshot, and aborts on untracked or ignored file collisions. HEAD is left intact. Review the working tree afterwards.</p>
      </div>
      <section className="ops-form-panel">
        <h2>Repository</h2>
        <div className="ops-form-row">
          <label>Repository path <input placeholder="/path/to/repository" value={path} onChange={e => { setPath(e.target.value); setLoadedPath(''); setItems([]); setTotal(0); setDiff(null); setDiffError(''); }} disabled={busy || pruning} /></label>
          <button type="button" className="ops-btn" disabled={!available || !repoCwd || busy || pruning} onClick={() => run('list')}>Load checkpoints</button>
        </div>
        <div className="ops-form-row">
          <label>Checkpoint label <input placeholder="before-refactor" value={label} onChange={e => setLabel(e.target.value)} maxLength={160} disabled={busy || pruning} /></label>
          <button className="kova-ops-primary" type="button" disabled={!available || !repoCwd || busy || pruning} onClick={() => run('save')}>Save checkpoint</button>
        </div>
      </section>
      <section className="ops-form-panel">
        <h2>Prune old checkpoints</h2>
        <p className="settings-hint">Remove older checkpoint refs and metadata while keeping the newest snapshots. Keep count is clamped to 1–200.</p>
        <div className="ops-form-row">
          <label>Keep newest checkpoints
            <input
              type="number"
              min={1}
              max={200}
              step={1}
              value={pruneKeep}
              disabled={busy || pruning}
              onChange={e => setPruneKeep(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="ops-btn"
            disabled={!available || !repoCwd || busy || pruning}
            onClick={() => void pruneOldCheckpoints()}
          >
            {pruning ? 'Pruning…' : 'Prune old checkpoints'}
          </button>
        </div>
      </section>
    </>}
    {message && (failed ? <div role="alert">{message}{' '}
      <button type="button" disabled={busy || !repoCwd} onClick={() => void run('list')}>Retry checkpoint list</button>
    </div> : <p role="status">{message}</p>)}
    {loadedPath && <section className="ops-form-panel"><h2>Search checkpoints</h2>
      <p className="settings-hint">Filter saved checkpoints by label or id (query) and/or commit prefix. Protected prefixes release- and pin- carry a lock badge.</p>
      <div className="ops-form-row">
        <label>Query <input placeholder="label or id…" value={searchQuery} onChange={e => setSearchQuery(e.target.value)} disabled={searchBusy || busy || pruning} /></label>
      </div>
      <div className="ops-form-row">
        <label>Commit prefix <input placeholder="abc123…" value={searchCommitPrefix} onChange={e => setSearchCommitPrefix(e.target.value)} disabled={searchBusy || busy || pruning} /></label>
      </div>
      <div className="ops-form-row">
        <button type="button" className="ops-btn" disabled={searchBusy || busy || pruning} onClick={() => void runSearch()}>{searchBusy ? 'Searching…' : 'Search'}</button>
        {Boolean(searchQuery.trim() || searchCommitPrefix.trim()) && (
          <button type="button" className="ops-btn" disabled={searchBusy || busy || pruning} onClick={() => void clearSearch()}>Clear</button>
        )}
      </div>
    </section>}
    {loadedPath && <section><h2>Saved checkpoints</h2>{items.length ? <><ul>{items.map(item => <li key={item.id} className="settings-row">
      <div><strong>{item.label || item.id}{isProtectedCheckpoint(item.label) && <span className="cp-badge cp-badge--prot">Prot</span>}</strong><small>{item.id}</small><small>{new Date(item.createdAt).toLocaleString()}</small></div>
      <div className="settings-form">
        <button type="button" disabled={busy || diffBusy} onClick={() => void loadCheckpointDiff(item.id)}>{diffBusy && diffLoadingId === item.id ? 'Loading diff…' : 'View diff'}</button>
        <button type="button" disabled={busy} onClick={() => requestRestore(item.id)}>Restore</button>
      </div>
    </li>)}</ul>{total > items.length && <p className="settings-truncation" role="status">Showing the newest {items.length} of {total} checkpoints. Older snapshots remain in Git refs.</p>}</> : <p className="settings-state">No checkpoints found. Save one to record tracked changes.</p>}</section>}
    {diffError && <p role="alert">{diffError}</p>}
    {diff && <section>
      <h2>Checkpoint diff · {items.find(item => item.id === diff.id)?.label || diff.id}</h2>
      <p className="settings-hint">Comparing checkpoint <code>{diff.id}</code> ({diff.commit.slice(0, 12)}) with the current working tree in <code>{loadedPath}</code>. Untracked files are excluded.</p>
      {diff.identical
        ? <p role="status">Working tree matches this checkpoint exactly.</p>
        : <>
            <p role="status">{diff.fileCount} changed {diff.fileCount === 1 ? 'file' : 'files'} · +{diff.insertions} / −{diff.deletions} lines</p>
            {diff.truncated && <p role="status">Showing the first {diff.files.length} of {diff.fileCount} changed files (500-file limit).</p>}
            <table>
              <thead><tr><th scope="col">Path</th><th scope="col">Status</th><th scope="col">Added</th><th scope="col">Removed</th></tr></thead>
              <tbody>{diff.files.map(file => <tr key={file.path}>
                <td><code>{file.path}</code></td><td>{file.status}</td><td>+{file.added}</td><td>−{file.removed}</td>
              </tr>)}</tbody>
            </table>
          </>}
    </section>}
    {available && <>
      <section>
        <h2>Working tree diff</h2>
        <p className="settings-hint">Read-only <code>git status --short</code> and <code>git diff</code> for the chosen directory. Large diffs are truncated at 512 KB.</p>
        <div className="settings-form">
          <label>Directory (optional) <input value={worktreeCwd} onChange={e => { setWorktreeCwd(e.target.value); setSummaryError(''); }} placeholder={repoCwd || 'Backend working directory'} disabled={summaryBusy} /></label>
          <button type="button" disabled={summaryBusy} onClick={() => void loadWorktreeDiff()}>{summaryBusy ? 'Loading…' : 'Load diff summary'}</button>
        </div>
        {summaryError && <p role="alert">{summaryError}</p>}
        {summary && <>
          <p role="status">{summary.ok ? `Status and diff loaded for ${summary.cwd}.` : `Git status failed for ${summary.cwd}.`}</p>
          {summary.truncated && <p role="status">Diff truncated to the first 512 KB.</p>}
          <h3>Status</h3>
          <pre aria-label="Working tree status">{summary.status || 'Working tree clean.'}</pre>
          <h3>Diff</h3>
          <pre aria-label="Working tree diff">{summary.diff || 'No tracked changes.'}</pre>
        </>}
      </section>
      <section>
        <h2>Replay timeline</h2>
        <p className="settings-hint">Replay events are stored in <code>replay.json</code> and capped at the newest 1000 events. Events are opaque JSON supplied by callers.</p>
        <div className="settings-form">
          <button type="button" disabled={replayBusy} onClick={() => void loadReplay()}>{replayBusy ? 'Working…' : 'Load replay timeline'}</button>
        </div>
        <form onSubmit={appendReplay} noValidate>
          <label htmlFor="checkpoint-replay-event">Append replay event (JSON)</label>
          <textarea id="checkpoint-replay-event" rows={3} value={replayEvent} disabled={replayBusy} placeholder={'{"type":"note","detail":"reviewed diff"}'} onChange={e => { setReplayEvent(e.target.value); setReplayError(''); setReplayNotice(''); }} />
          <div className="settings-form">
            <button type="submit" disabled={replayBusy || !replayEvent.trim()}>Append event</button>
          </div>
        </form>
        {replayError && <p role="alert">{replayError}</p>}
        {replayNotice && <p role="status">{replayNotice}</p>}
        {replay && (replay.events.length
          ? <><p className="settings-hint">{replay.events.length} of {replay.total} event{replay.total === 1 ? '' : 's'} shown{replay.truncated ? ' (limited to newest 1000)' : ''}.</p>
            <ol>{replay.events.map((event, index) => <li key={index}><pre>{formatReplayEvent(event)}</pre></li>)}</ol></>
          : <p className="settings-state">No replay events recorded yet.</p>)}
      </section>
    </>}
    {confirmId && <CheckpointRestoreDialog key={confirmId} id={confirmId} repoCwd={loadedPath}
      onCancel={cancelRestore} onConfirm={() => void confirmRestore()} />}
  </main>;
}
