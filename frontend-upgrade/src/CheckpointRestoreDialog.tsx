import { useEffect, useRef, useState } from 'react';
import { previewCheckpointRestore, type CheckpointRestorePreview } from './engineRuntimeIpc';

export default function CheckpointRestoreDialog({ id, repoCwd, onCancel, onConfirm }: {
  id: string; repoCwd: string; onCancel: () => void; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<CheckpointRestorePreview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);
  useEffect(() => {
    let active = true;
    previewCheckpointRestore(id, repoCwd).then(
      result => { if (active) setPreview(result); },
      reason => { if (active) setError(String(reason)); },
    );
    return () => { active = false; };
  }, [id, repoCwd]);
  return <dialog ref={dialog} className="settings-dialog-card kova-tool-dialog" onCancel={e => { e.preventDefault(); onCancel(); }} aria-labelledby="restore-preview-title">
    <h2 id="restore-preview-title">Restore checkpoint?</h2>
    <p>Restore {id} in {repoCwd}. This resets the index to the snapshot and removes tracked files added since it. HEAD stays intact. Untracked or ignored collisions abort the restore.</p>
    {error ? <p role="alert">Preview failed: {error}</p> : !preview ? <p role="status">Loading preview…</p> : <>
      <p role="status">{preview.identical ? 'Working tree matches the checkpoint.' : `${preview.fileCount} changed files · +${preview.insertions} / −${preview.deletions}`}</p>
      {preview.truncated && <p>File list truncated.</p>}
      <ul>{preview.files.map(file => <li key={file.path}><code>{file.path}</code> · {file.status} +{file.added} / −{file.removed}</li>)}</ul>
    </>}
    <div className="settings-form">
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" disabled={!preview} onClick={onConfirm}>Restore</button>
    </div>
  </dialog>;
}
