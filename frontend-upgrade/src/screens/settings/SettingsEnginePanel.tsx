import SessionReplayDrawer from '../../components/SessionReplayDrawer';
import { rewindSessionFiles } from '../../engineRuntimeIpc';
import { useCallback, useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { EmptyState, LoadingSkeleton } from '../../UiStates';

type SessionSummary = {
  id: string;
  workspaceId: string;
  title: string;
  repoCwd: string;
  providerId: string;
  model: string;
  headSeq: number;
  forkedFromSessionId: string | null;
  forkedFromSeq: number | null;
  createdAtMs: number;
  updatedAtMs: number;
};

type SessionEvent = {
  sessionId: string;
  seq: number;
  parentSeq: number | null;
  eventType: string;
  payloadJson: string;
  prevHash: string;
  entryHash: string;
  createdAtMs: number;
};

type ChainVerification = {
  sessionId: string;
  ok: boolean;
  checked: number;
  brokenAtSeq: number | null;
};

type MemoryEntry = {
  id: string;
  workspaceId: string;
  scopeTag: string;
  title: string;
  content: string;
  salience: number;
  accessCount: number;
  createdAtMs: number;
  updatedAtMs: number;
};

type MemoryIdentityFileName = 'MEMORY.md' | 'USER.md' | 'SOUL.md' | 'TOOLS.md';
const MEMORY_IDENTITY_FILES: MemoryIdentityFileName[] = ['MEMORY.md', 'USER.md', 'SOUL.md', 'TOOLS.md'];

function errorText(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const s = String(reason ?? '').trim();
  return s || 'Request failed';
}

export function EngineSessionsMemoryPanel({ activeWorkspaceId }: { activeWorkspaceId: string | null }) {
  const available = isTauri();
  const workspaceId = activeWorkspaceId?.trim() || 'company';

  const [replayId, setReplayId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(available);
  const [sessionsError, setSessionsError] = useState('');
  const [verifyMap, setVerifyMap] = useState<Record<string, ChainVerification>>({});
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [restore, setRestore] = useState<SessionEvent | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [eventsLoading, setEventsLoading] = useState(false);

  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoriesLoading, setMemoriesLoading] = useState(available);
  const [memoryError, setMemoryError] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memTag, setMemTag] = useState('general');
  const [notice, setNotice] = useState('');

  const [identityFiles, setIdentityFiles] = useState<Record<MemoryIdentityFileName, string>>({
    'MEMORY.md': '',
    'USER.md': '',
    'SOUL.md': '',
    'TOOLS.md': '',
  });
  const [activeIdentityFile, setActiveIdentityFile] = useState<MemoryIdentityFileName>('MEMORY.md');
  const [identityLoading, setIdentityLoading] = useState(available);
  const [identitySaving, setIdentitySaving] = useState(false);
  const [identityError, setIdentityError] = useState('');

  const loadSessions = useCallback(async () => {
    if (!available) return;
    setSessionsLoading(true);
    setSessionsError('');
    try {
      const list = await invoke<SessionSummary[]>('engine_session_list', { workspaceId });
      setSessions(Array.isArray(list) ? list : []);
    } catch (reason) {
      setSessionsError(errorText(reason));
    } finally {
      setSessionsLoading(false);
    }
  }, [available, workspaceId]);

  const loadMemories = useCallback(async (q: string) => {
    if (!available) return;
    setMemoriesLoading(true);
    setMemoryError('');
    try {
      const list = await invoke<MemoryEntry[]>('engine_memory_search', {
        workspaceId,
        query: q,
        limit: 20,
      });
      setMemories(Array.isArray(list) ? list : []);
    } catch (reason) {
      setMemoryError(errorText(reason));
    } finally {
      setMemoriesLoading(false);
    }
  }, [available, workspaceId]);

  const loadIdentityFiles = useCallback(async () => {
    if (!available) return;
    setIdentityLoading(true);
    setIdentityError('');
    try {
      const res = await invoke<Record<string, unknown>>('kova_memory_files_read');
      const pick = (a: string, b: string) =>
        typeof res?.[a] === 'string' ? (res[a] as string) : typeof res?.[b] === 'string' ? (res[b] as string) : '';
      const next: Record<MemoryIdentityFileName, string> = {
        'MEMORY.md': pick('MEMORY.md', 'memory'),
        'USER.md': pick('USER.md', 'user'),
        'SOUL.md': pick('SOUL.md', 'soul'),
        'TOOLS.md': pick('TOOLS.md', 'tools'),
      };
      setIdentityFiles(next);
    } catch (reason) {
      setIdentityError(errorText(reason));
    } finally {
      setIdentityLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (!available) {
      setSessionsLoading(false);
      setMemoriesLoading(false);
      setIdentityLoading(false);
      return;
    }
    void loadSessions();
    void loadMemories('');
    void loadIdentityFiles();
  }, [available, loadSessions, loadMemories, loadIdentityFiles]);

  async function saveIdentityFile() {
    if (!available || identitySaving) return;
    setIdentitySaving(true);
    setIdentityError('');
    try {
      await invoke('kova_memory_file_write', {
        target: activeIdentityFile,
        content: identityFiles[activeIdentityFile],
      });
      setNotice(identityFiles[activeIdentityFile] === '' ? `Cleared ${activeIdentityFile}` : `Saved ${activeIdentityFile}`);
    } catch (reason) {
      setIdentityError(errorText(reason));
    } finally {
      setIdentitySaving(false);
    }
  }

  async function verifySession(sessionId: string) {
    setSessionsError('');
    try {
      const res = await invoke<ChainVerification>('engine_session_verify', { sessionId });
      setVerifyMap(prev => ({ ...prev, [sessionId]: res }));
      setNotice(res.ok ? `Chain verified (${res.checked} events)` : `Chain broken at seq ${res.brokenAtSeq ?? '?'}`);
    } catch (reason) {
      setSessionsError(errorText(reason));
    }
  }

  async function openEvents(sessionId: string) {
    if (selectedSessionId === sessionId) {
      setSelectedSessionId(null);
      setEvents([]);
      return;
    }
    setSelectedSessionId(sessionId);
    setEventsLoading(true);
    setSessionsError('');
    try {
      const list = await invoke<SessionEvent[]>('engine_session_events', { sessionId });
      setEvents(Array.isArray(list) ? list : []);
    } catch (reason) {
      setSessionsError(errorText(reason));
    } finally {
      setEventsLoading(false);
    }
  }

  async function forkSessionAt(session: SessionSummary, atSeq: number) {
    setSessionsError('');
    try {
      const forked = await invoke<SessionSummary>('engine_session_fork', {
        sessionId: session.id,
        atSeq,
        title: `${session.title.slice(0, 80)} (fork @${atSeq})`,
      });
      setNotice(`Forked session ${forked.id} at seq ${atSeq}`);
      await loadSessions();
    } catch (reason) {
      setSessionsError(errorText(reason));
    }
  }

  async function restoreFiles(session: SessionSummary, event: SessionEvent) {
    setRestoring(true);
    setSessionsError('');
    try {
      const result = await rewindSessionFiles(session.id, event.seq, session.repoCwd, true);
      if (!result.filesRolledBack) throw new Error('No files restored.');
      setNotice('Restored tracked files from checkpoint #' + event.seq);
      setRestore(null);
      await loadSessions();
    } catch (error) { setSessionsError(errorText(error)); }
    finally { setRestoring(false); }
  }

  async function revertSessionTo(sessionId: string, toSeq: number) {
    setSessionsError('');
    try {
      await invoke<SessionSummary>('engine_session_revert', { sessionId, toSeq });
      setNotice(`Reverted session to seq ${toSeq}`);
      await loadSessions();
      if (selectedSessionId === sessionId) {
        const list = await invoke<SessionEvent[]>('engine_session_events', { sessionId });
        setEvents(Array.isArray(list) ? list : []);
      }
    } catch (reason) {
      setSessionsError(errorText(reason));
    }
  }

  async function saveNewMemory() {
    if (!memTitle.trim() || !memContent.trim()) return;
    setMemoryError('');
    try {
      await invoke<MemoryEntry>('engine_memory_save', {
        workspaceId,
        title: memTitle.trim(),
        content: memContent.trim(),
        scopeTag: memTag.trim() || null,
        salience: 1.5,
      });
      setMemTitle('');
      setMemContent('');
      setNotice('Saved FTS5 memory');
      await loadMemories(memoryQuery);
    } catch (reason) {
      setMemoryError(errorText(reason));
    }
  }

  async function removeMemory(id: string) {
    setMemoryError('');
    try {
      await invoke('engine_memory_delete', { workspaceId, id });
      setNotice('Deleted memory');
      await loadMemories(memoryQuery);
    } catch (reason) {
      setMemoryError(errorText(reason));
    }
  }

  if (!available) {
    return (
      <section className="sp-sheet" aria-label="Engine sessions and memory">
        <div className="sp-sheet-head">
          <div>
            <h2>Engine sessions &amp; FTS5 memory</h2>
            <p>Hash-chained session logs, fork/revert, and closed-loop SQLite memory</p>
          </div>
        </div>
        <div className="sp-empty-inline" role="status">
          <strong>Desktop app required</strong>
          <p>Engine sessions and FTS5 memory run only inside the Tauri desktop app</p>
        </div>
      </section>
    );
  }

  return (
    <>
      {notice && (
        <div className="sp-banner sp-banner--success" role="status" style={{ marginTop: 0 }}>
          <span>{notice}</span>
        </div>
      )}

      {replayId && <SessionReplayDrawer key={replayId} sessionId={replayId} onClose={() => setReplayId(null)} />}
      <section className="sp-sheet" aria-labelledby="sp-heading-engine-sessions">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-engine-sessions">Engine sessions (SHA-256 chain)</h2>
            <p>Inspect event logs, verify integrity, fork branches, or revert a session in <span className="sp-mono">{workspaceId}</span></p>
          </div>
          <button type="button" className="sp-btn" onClick={() => void loadSessions()}>Refresh</button>
        </div>

        {sessionsError && (
          <div className="sp-inline-pad">
            <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
              <span>{sessionsError}</span>
            </div>
          </div>
        )}

        {sessionsLoading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading engine sessions" count={2} variant="row" />
          </div>
        ) : sessions.length === 0 ? (
          <div className="sp-inline-pad">
            <EmptyState title="No engine sessions yet" description="Run a coding prompt in Kova Work to create a hash-chained session log." />
          </div>
        ) : (
          <ul className="sp-rows">
            {sessions.map(session => {
              const verified = verifyMap[session.id];
              const isOpen = selectedSessionId === session.id;
              return (
                <li key={session.id} className="sp-row" style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <div className="sp-row-label">
                      <span className="sp-row-title">{session.title}</span>
                      <p className="sp-row-desc">
                        <span className="sp-mono">{session.providerId} · {session.model}</span> · {session.headSeq} events
                        {session.forkedFromSeq !== null && ` · fork @${session.forkedFromSeq}`}
                      </p>
                    </div>
                    <div className="sp-control-inline">
                      {verified && (
                        <span className={`sp-status-tag ${verified.ok ? 'sp-status-tag--ok' : 'sp-status-tag--warn'}`}>
                          {verified.ok ? `Valid (${verified.checked})` : `Broken @${verified.brokenAtSeq ?? '?'}`}
                        </span>
                      )}
                      <button type="button" className="sp-btn" onClick={() => setReplayId(session.id)}>Replay / audit</button>
                      <button type="button" className="sp-btn" onClick={() => void verifySession(session.id)}>Verify</button>
                      <button type="button" className="sp-btn" onClick={() => void openEvents(session.id)}>
                        {isOpen ? 'Hide events' : 'Events'}
                      </button>
                      <button type="button" className="sp-btn" onClick={() => void forkSessionAt(session, session.headSeq)}>
                        Fork
                      </button>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="sp-table-wrap">
                      {restore && restore.sessionId === session.id && events.includes(restore) && <div className="sp-confirm">
                        <p>Restore checkpoint #{restore.seq} in {session.repoCwd}? Git will overwrite and stage tracked files from the snapshot. Later files may remain. Save local edits first. Chat history stays unchanged.</p>
                        <button type="button" className="sp-btn" disabled={restoring} onClick={() => setRestore(null)}>Cancel</button>
                        <button type="button" className="sp-btn sp-btn--danger" disabled={restoring} onClick={() => void restoreFiles(session, restore)}>Confirm restore</button>
                      </div>}
                      {eventsLoading ? (
                        <LoadingSkeleton label="Loading events" count={2} variant="row" />
                      ) : (
                        <table className="sp-kv-table">
                          <tbody>
                            {events.map(ev => (
                              <tr key={ev.seq}>
                                <th scope="row" className="sp-mono">#{ev.seq} {ev.eventType}</th>
                                <td style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                  <span className="sp-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 360 }} title={ev.payloadJson}>
                                    {ev.payloadJson}
                                  </span>
                                  <span className="sp-control-inline">
                                    <button type="button" className="sp-btn" onClick={() => void forkSessionAt(session, ev.seq)}>Fork here</button>
                                    {ev.eventType === 'turn_checkpoint' && ev.sessionId === session.id &&
                                      <button type="button" className="sp-btn" disabled={restoring} onClick={() => setRestore(ev)}>Restore files</button>}
                                    {ev.seq < session.headSeq && (
                                      <button type="button" className="sp-btn sp-btn--danger" onClick={() => void revertSessionTo(session.id, ev.seq)}>Revert</button>
                                    )}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-engine-memory">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-engine-memory">FTS5 workspace memory</h2>
            <p>Progressive-disclosure notes and automatic <span className="sp-mono">auto-run</span> learnings recalled by the Rust engine</p>
          </div>
          <div className="sp-control-inline">
            <input
              type="search"
              className="sp-input"
              aria-label="Search memory"
              placeholder="Search memory…"
              value={memoryQuery}
              onChange={e => setMemoryQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void loadMemories(memoryQuery); }}
            />
            <button type="button" className="sp-btn" onClick={() => void loadMemories(memoryQuery)}>Search</button>
          </div>
        </div>

        {memoryError && (
          <div className="sp-inline-pad">
            <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
              <span>{memoryError}</span>
            </div>
          </div>
        )}

        <div className="sp-form-grid">
          <div className="sp-field">
            <label htmlFor="sp-mem-title">Title</label>
            <input id="sp-mem-title" className="sp-input" type="text" placeholder="Architecture rule" value={memTitle} onChange={e => setMemTitle(e.target.value)} />
          </div>
          <div className="sp-field">
            <label htmlFor="sp-mem-tag">Scope tag</label>
            <input id="sp-mem-tag" className="sp-input" type="text" placeholder="general" value={memTag} onChange={e => setMemTag(e.target.value)} />
          </div>
          <div className="sp-field" style={{ gridColumn: '1 / -1' }}>
            <label htmlFor="sp-mem-content">Content</label>
            <div className="sp-control-inline">
              <input id="sp-mem-content" className="sp-input" style={{ flex: 1 }} type="text" placeholder="Facts or conventions the engine should recall across sessions" value={memContent} onChange={e => setMemContent(e.target.value)} />
              <button type="button" className="sp-btn sp-btn--primary" disabled={!memTitle.trim() || !memContent.trim()} onClick={() => void saveNewMemory()}>Save</button>
            </div>
          </div>
        </div>

        {memoriesLoading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading memories" count={2} variant="row" />
          </div>
        ) : memories.length === 0 ? (
          <div className="sp-inline-pad">
            <EmptyState title="No memories found" description="Save a note above or complete a tool-calling run to record an auto-run learning." />
          </div>
        ) : (
          <ul className="sp-rows" style={{ borderTop: '1px solid var(--line-soft)' }}>
            {memories.map(m => (
              <li key={m.id} className="sp-row">
                <div className="sp-row-label">
                  <div className="sp-control-inline">
                    <span className="sp-status-tag sp-status-tag--ok">{m.scopeTag}</span>
                    <span className="sp-row-title">{m.title}</span>
                  </div>
                  <p className="sp-row-desc">{m.content}</p>
                </div>
                <div className="sp-row-control">
                  <button type="button" className="sp-btn sp-btn--danger" onClick={() => void removeMemory(m.id)}>Delete</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-memory-identity">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-memory-identity">Memory &amp; Identity Files</h2>
            <p>Edit persistent <span className="sp-mono">MEMORY.md</span>, <span className="sp-mono">USER.md</span>, <span className="sp-mono">SOUL.md</span>, and <span className="sp-mono">TOOLS.md</span> for <span className="sp-mono">{workspaceId}</span></p>
          </div>
          <div className="sp-control-inline">
            <button type="button" className="sp-btn" disabled={identityLoading || identitySaving} onClick={() => void loadIdentityFiles()}>
              Refresh
            </button>
            <button type="button" className="sp-btn sp-btn--primary" disabled={identityLoading || identitySaving} onClick={() => void saveIdentityFile()}>
              {identitySaving ? 'Saving…' : `Save ${activeIdentityFile}`}
            </button>
          </div>
        </div>

        {identityError && (
          <div className="sp-inline-pad">
            <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
              <span>{identityError}</span>
            </div>
          </div>
        )}

        <div className="sp-inline-pad" style={{ display: 'grid', gap: 10 }}>
          <div className="sp-segmented" role="tablist" aria-label="Memory and identity files">
            {MEMORY_IDENTITY_FILES.map((fileName) => (
              <button
                key={fileName}
                type="button"
                role="tab"
                className="sp-seg-btn"
                aria-selected={activeIdentityFile === fileName}
                aria-pressed={activeIdentityFile === fileName}
                onClick={() => setActiveIdentityFile(fileName)}
              >
                {fileName}
              </button>
            ))}
          </div>
          {identityLoading ? (
            <LoadingSkeleton label={`Loading ${activeIdentityFile}`} count={2} variant="row" />
          ) : (
            <textarea
              aria-label={`Contents of ${activeIdentityFile}`}
              className="sp-input sp-mono"
              rows={8}
              spellCheck={false}
              value={identityFiles[activeIdentityFile]}
              placeholder={`Write ${activeIdentityFile} instructions here…`}
              onChange={(e) => {
                const val = e.target.value;
                setIdentityFiles((prev) => ({ ...prev, [activeIdentityFile]: val }));
              }}
              style={{ width: '100%', resize: 'vertical', lineHeight: 1.5 }}
            />
          )}
        </div>
      </section>
    </>
  );
}
