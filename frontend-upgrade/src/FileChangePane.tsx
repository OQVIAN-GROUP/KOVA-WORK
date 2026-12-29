import { useEffect, useRef } from 'react';
import { parseDiffLines } from './engineRouting';
import { emitToast } from './toastLogic';

export type FileChange = { path: string; added: number; removed: number; diff: string };
export type FileHistoryItem = FileChange & { id: string };

export default function FileChangePane({ changes, selected, onSelect, onClose }: {
  changes: FileHistoryItem[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const change = changes.find(item => item.id === selected);
  const lines = change ? parseDiffLines(change.diff, Number.MAX_SAFE_INTEGER).lines : [];
  useEffect(() => { heading.current?.focus(); }, [selected]);
  return (
    <aside id="kova-code-history" className="kova-file-pane" aria-label="Code history"
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <header>
        <h2 ref={heading} tabIndex={-1} title={change?.path}>{change ? change.path : 'Code history'}</h2>
        <button type="button" className="kova-run-link" onClick={onClose} aria-label="Close code history">Close</button>
      </header>
      {change ? <>
        <div className="kova-file-pane-actions">
          <button type="button" className="kova-run-link" onClick={() => onSelect(null)}>All changes</button>
          <span className="change-added">+{change.added}</span>
          <span className="change-removed">−{change.removed}</span>
          <button type="button" className="kova-run-link" onClick={() => {
            const notify = (title: string) => emitToast({ category: 'question_permission', title, body: change.path });
            if (!navigator.clipboard) { notify('Could not copy diff'); return; }
            void navigator.clipboard.writeText(change.diff).then(() => notify('Copied diff'), () => notify('Could not copy diff'));
          }}>Copy diff</button>
        </div>
        <pre tabIndex={0} aria-label="Diff content">
          {lines.map((line, index) => (
            <div key={index} className={`kova-diff-line kova-diff-line--${line.kind}`}>{line.text || ' '}</div>
          ))}
        </pre>
      </> : <div className="kova-file-history-list">
        {changes.length ? [...changes].reverse().map(item => (
          <button key={item.id} type="button" onClick={() => onSelect(item.id)} title={item.path}>
            <span>{item.path}</span><b className="change-added">+{item.added}</b><b className="change-removed">−{item.removed}</b>
          </button>
        )) : <p>No recorded file diffs in this chat.</p>}
      </div>}
    </aside>
  );
}
