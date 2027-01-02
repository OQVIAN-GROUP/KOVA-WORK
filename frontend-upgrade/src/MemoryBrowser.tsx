import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  clearMemories,
  deleteMemory,
  listMemories,
  updateMemory,
  type MemoryEntrySummary,
} from './engineRuntimeIpc';
import { parseMemoryEntries } from './enginePanelLogic';
import './memory-browser.css';

function errorText(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || 'Request failed';
}

type ScoredMemory = { entry: MemoryEntrySummary; ftsRank: number | null; semanticScore: number; fusedScore: number };

type Update = { workspaceId: string; ts: number; entries: {kind: string; title: string; path: string; action: string}[] };

function RecentLearning({ workspaceId }: {workspaceId: string}) {
  const [updates,setUpdates] = useState<Update[]>([]);
  const [error,setError] = useState('');
  useEffect(() => {
    let active = true;
    let revision = 0;
    function refresh() {
      const id = ++revision;
      void invoke<Update[]>('post_task_distillations_recent', {limit:20}).then(rows => {
        if (active && revision === id) setUpdates(rows.filter(row => row.workspaceId === workspaceId).reverse());
      }).catch(() => { if (active) setError('Could not load recent learning.'); });
    }
    const release = listen<Update>('post-task-distillation', e => {
      if (active && e.payload.workspaceId === workspaceId) refresh();
    }).catch(() => null);
    refresh();
    return () => { active = false; void release.then(stop => stop?.()); };
  }, [workspaceId]);
  return <section className="memory-browser-item">
    <strong>Recent Auto-Distillations</strong>
    {error && <p role="alert">{error}</p>}
    {!updates.length && !error && <p className="memory-browser-meta">No recent updates since launch.</p>}
    {updates.map((u,i) => u.entries.map((entry,j) => <div className="memory-browser-item-head" key={i + '-' + j}>
      <span>{entry.title} · {entry.action} · {new Date(u.ts).toLocaleString()}</span>
      <button type="button" onClick={() => {
        setError('');
        void invoke('open_distillation', {workspaceId,path:entry.path}).catch(() => setError('Could not open the saved file.'));
      }}>Open {entry.kind === 'skill' ? 'SKILL.md' : entry.kind === 'user' ? 'USER.md' : 'MEMORY.md'}</button>
    </div>))}
  </section>;
}

export default function MemoryBrowser({
  workspaceId,
  available,
  onClose,
}: {
  workspaceId: string;
  available: boolean;
  onClose: () => void;
}) {
  const [items, setItems] = useState<MemoryEntrySummary[]>([]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [scores, setScores] = useState<Record<string, ScoredMemory>>({});
  const [loading, setLoading] = useState(available);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editId, setEditId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTag, setEditTag] = useState('general');
  const [editSalience, setEditSalience] = useState('1');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(async () => {
    if (!available) {
      setLoading(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      if (search) {
        const hits = await invoke<ScoredMemory[]>('engine_memory_search_hybrid', { workspaceId, query: search, limit: 50 });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const entries = parseMemoryEntries(hits.map(hit => hit.entry));
        setItems(entries);
        setScores(Object.fromEntries(hits.map(hit => [hit.entry.id, hit])));
      } else {
        const raw = await listMemories(workspaceId, 500);
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setItems(parseMemoryEntries(raw));
        setScores({});
      }
    } catch (reason) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems([]);
      setScores({});
      setError(errorText(reason));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [available, workspaceId, search]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (editId) {
        event.preventDefault();
        setEditId(null);
      } else if (confirmDeleteId) {
        event.preventDefault();
        setConfirmDeleteId(null);
      } else if (confirmClear) {
        event.preventDefault();
        setConfirmClear(false);
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, editId, confirmDeleteId, confirmClear]);

  function beginEdit(item: MemoryEntrySummary) {
    setEditId(item.id);
    setEditTitle(item.title);
    setEditContent(item.content);
    setEditTag(item.scopeTag);
    setEditSalience(String(item.salience));
    setError('');
    setNotice('');
  }

  async function saveEdit(id: string) {
    if (!available || busyId) return;
    if (!editTitle.trim() || !editContent.trim()) {
      setError('Title and content are required.');
      return;
    }
    const salience = Number(editSalience);
    if (!editSalience.trim() || !Number.isFinite(salience) || salience < 0.1 || salience > 10) {
      setError('Salience must be between 0.1 and 10.');
      return;
    }
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await updateMemory(workspaceId, id, {
        title: editTitle.trim(),
        content: editContent.trim(),
        scopeTag: editTag.trim() || 'general',
        salience,
      });
      setEditId(null);
      setNotice('Memory updated.');
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function removeMemory(id: string) {
    if (!available || busyId) return;
    setConfirmDeleteId(null);
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      const result = await deleteMemory(workspaceId, id);
      setNotice(result?.removed ? 'Memory deleted.' : 'Memory was already removed.');
      if (editId === id) setEditId(null);
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function clearAll() {
    if (!available || busyId) return;
    setConfirmClear(false);
    setBusyId('all');
    setError('');
    setNotice('');
    try {
      const result = await clearMemories(workspaceId);
      setNotice(`Cleared ${result?.cleared ?? 0} memories.`);
      setEditId(null);
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusyId(null);
    }
  }

  const dialog = (
    <div
      className="memory-browser-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="memory-browser"
        role="dialog"
        aria-modal="true"
        aria-labelledby="memory-browser-title"
      >
        <header className="memory-browser-head">
          <div>
            <span className="memory-browser-eyebrow">Workspace memory</span>
            <h2 id="memory-browser-title">Memory inspector</h2>
            <p>
              Saved memories for <code>{workspaceId}</code> · {items.length} shown
            </p>
          </div>
          <div className="memory-browser-head-actions">
            <button type="button" disabled={!available || loading} onClick={() => void load()}>
              Refresh
            </button>
            <button
              type="button"
              className="memory-browser-danger"
              disabled={!available || loading || Boolean(busyId) || items.length === 0}
              onClick={() => setConfirmClear(true)}
            >
              Clear all
            </button>
            <button type="button" onClick={onClose}>Close</button>
          </div>
        </header>

        <form className="memory-browser-item-head" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); }}>
          <input type="search" aria-label="Search hybrid memory" placeholder="Search by keyword or meaning"
            value={query} onChange={event => { setQuery(event.target.value); if (!event.target.value) setSearch(''); }} />
          <button type="submit" disabled={!available}>Search</button>
          {search && <button type="button" onClick={() => { setQuery(''); setSearch(''); }}>Clear search</button>}
        </form>
        {available && <RecentLearning key={workspaceId} workspaceId={workspaceId} />}
        {!available && (
          <p className="memory-browser-state" role="status">
            Open the desktop app to browse and manage workspace memories.
          </p>
        )}
        {error && <p className="memory-browser-error" role="alert">{error}</p>}
        {notice && <p className="memory-browser-notice" role="status">{notice}</p>}
        {confirmClear && (
          <div className="memory-browser-confirm" role="alertdialog" aria-label="Clear all memories">
            <p>Delete all memories in <code>{workspaceId}</code>? This cannot be undone.</p>
            <div>
              <button type="button" onClick={() => setConfirmClear(false)}>Cancel</button>
              <button type="button" className="memory-browser-danger" onClick={() => void clearAll()}>
                Clear all memories
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="memory-browser-state" role="status">Loading memories…</p>
        ) : items.length === 0 && available ? (
          <p className="memory-browser-state">No saved memories yet.</p>
        ) : (
          <ul className="memory-browser-list">
            {items.map(item => (
              <li key={item.id} className="memory-browser-item">
                <div className="memory-browser-item-head">
                  <div>
                    <strong>{item.title}</strong>
                    <span className="memory-browser-tag">{item.scopeTag}</span>
                  </div>
                  <div className="memory-browser-actions">
                    <button
                      type="button"
                      disabled={Boolean(busyId)}
                      onClick={() => beginEdit(item)}
                    >
                      Edit
                    </button>
                    {confirmDeleteId === item.id ? (
                      <>
                        <button type="button" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                        <button
                          type="button"
                          className="memory-browser-danger"
                          disabled={busyId === item.id}
                          onClick={() => void removeMemory(item.id)}
                        >
                          {busyId === item.id ? 'Deleting…' : 'Confirm delete'}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="memory-browser-danger"
                        disabled={Boolean(busyId)}
                        onClick={() => setConfirmDeleteId(item.id)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
                {editId === item.id ? (
                  <div className="memory-browser-edit">
                    <label>
                      Title
                      <input
                        value={editTitle}
                        maxLength={160}
                        onChange={event => setEditTitle(event.target.value)}
                      />
                    </label>
                    <label>
                      Content
                      <textarea
                        rows={3}
                        value={editContent}
                        onChange={event => setEditContent(event.target.value)}
                      />
                    </label>
                    <div className="memory-browser-edit-row">
                      <label>
                        Scope tag
                        <input
                          value={editTag}
                          maxLength={64}
                          onChange={event => setEditTag(event.target.value)}
                        />
                      </label>
                      <label>
                        Salience (0.1–10)
                        <input
                          type="number"
                          min={0.1}
                          max={10}
                          step={0.1}
                          value={editSalience}
                          onChange={event => setEditSalience(event.target.value)}
                        />
                      </label>
                    </div>
                    <div className="memory-browser-edit-actions">
                      <button type="button" disabled={Boolean(busyId)} onClick={() => setEditId(null)}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="memory-browser-primary"
                        disabled={busyId === item.id}
                        onClick={() => void saveEdit(item.id)}
                      >
                        {busyId === item.id ? 'Saving…' : 'Save changes'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="memory-browser-content">{item.content}</p>
                )}
                {scores[item.id] && <p className="memory-browser-meta">
                  FTS rank {scores[item.id].ftsRank ?? 'No match'} · Semantic {scores[item.id].semanticScore.toFixed(3)} · Fused {scores[item.id].fusedScore.toFixed(4)}
                </p>}
                <p className="memory-browser-meta">
                  Salience {item.salience.toFixed(2)} · {item.accessCount} recall{item.accessCount === 1 ? '' : 's'} · updated{' '}
                  {new Date(item.updatedAtMs).toLocaleString()}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
