import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseDiffLines } from './engineRouting';
import { emitToast } from './toastLogic';
import { runClock } from './runTranscript';
import { Icon } from './screens/work-icons';
import { groupFileHistory } from './fileHistory';

export type FileChange = { path: string; added: number; removed: number; diff: string };
export type FileHistoryItem = FileChange & { id: string; startedAt?: number };

export default function FileChangePane({ changes, selected, onSelect, onClose }: {
  changes: FileHistoryItem[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const lastSelected = useRef<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const change = changes.find(item => item.id === selected);
  const groups = useMemo(() => {
    const all = groupFileHistory(changes);
    const q = filter.trim().toLowerCase();
    return q ? all.filter(g => g.path.toLowerCase().includes(q)) : all;
  }, [changes, filter]);
  const lines = change ? parseDiffLines(change.diff, Number.MAX_SAFE_INTEGER).lines : [];
  useLayoutEffect(() => {
    if (list.current) {
      list.current.scrollTop = listScroll.current;
      const previous = Array.from(list.current.querySelectorAll<HTMLButtonElement>('button')).find(button => button.dataset.revision === lastSelected.current);
      if (previous) { previous.focus({ preventScroll: true }); return; }
    }
    if (selected) lastSelected.current = selected;
    heading.current?.focus();
  }, [selected]);
  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedId]);
  async function copyDiff() {
    if (!change) return;
    try {
      await navigator.clipboard.writeText(change.diff);
      setCopiedId(change.id);
    } catch {
      emitToast({ category: 'question_permission', title: 'Could not copy diff', body: change.path });
    }
  }
  return (
    <aside id="kova-code-history" className="kova-file-pane" aria-label="Code history"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
        const target = event.target as HTMLElement | null;
        if (change || target?.tagName === 'INPUT' || !list.current) return;
        if (event.key === 'ArrowDown' || event.key === 'j' || event.key === 'ArrowUp' || event.key === 'k') {
          const buttons = Array.from(list.current.querySelectorAll<HTMLButtonElement>('button[data-revision]'));
          if (!buttons.length) return;
          const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = (event.key === 'ArrowDown' || event.key === 'j')
            ? Math.min(buttons.length - 1, idx + 1)
            : Math.max(0, idx <= 0 ? 0 : idx - 1);
          event.preventDefault();
          buttons[next]?.focus();
        }
      }}>
      <header data-full-path={change?.path}>
        {change && <button type="button" className="kova-file-action" title="All changes" aria-label="All changes" onClick={() => { setCopiedId(null); onSelect(null); }}><Icon name="arrow-left" size={17} /></button>}
        <h2 ref={heading} tabIndex={-1} title={change?.path} aria-label={change?.path}>{change ? change.path.split(/[\\/]/).pop() : 'Code history'}</h2>
        {change && <>
          <span className="change-added">+{change.added}</span><span className="change-removed">−{change.removed}</span>
          <button type="button" className="kova-file-action" title={copiedId === change.id ? 'Copied diff' : 'Copy diff'} aria-label={copiedId === change.id ? 'Copied diff' : 'Copy diff'} onClick={() => void copyDiff()}>
            <Icon name={copiedId === change.id ? 'check' : 'copy'} size={17} />
          </button>
        </>}
        <button type="button" className="kova-file-action" title="Close code history" aria-label="Close code history" onClick={onClose}><Icon name="close" size={17} /></button>
      </header>
      {change ? <pre tabIndex={0} aria-label="Diff content">
        {lines.map((line, index) => (
          <div key={index} className={`kova-diff-line kova-diff-line--${line.kind}`}>{line.text || ' '}</div>
        ))}
      </pre> : <div className="kova-file-history-list" ref={list} onScroll={event => { listScroll.current = event.currentTarget.scrollTop; }}>
        {changes.length > 0 && (
          <input
            type="search"
            value={filter}
            onChange={event => setFilter(event.target.value)}
            placeholder="Filter files…"
            aria-label="Filter changed files"
            style={{ width: '100%', boxSizing: 'border-box', marginBottom: 8, padding: '6px 8px' }}
          />
        )}
        {groups.length ? groups.map(group => <section key={group.path}>
          <h3 title={group.path}>{group.path}</h3>
          {group.revisions.map(item => {
            const time = runClock(item.startedAt, true);
            return <button key={item.id} data-revision={item.id} type="button" onClick={() => onSelect(item.id)} title={group.path}>
              <span>Revision {item.revision}{time && <time dateTime={time.dateTime}>Turn started {time.label}</time>}</span>
              <b className="change-added">+{item.added}</b><b className="change-removed">−{item.removed}</b>
            </button>;
          })}
        </section>) : <p>No recorded file diffs in this chat.</p>}
      </div>}
    </aside>
  );
}
