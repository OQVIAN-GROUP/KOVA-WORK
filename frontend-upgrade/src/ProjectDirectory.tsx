import { memo, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Icon } from './screens/work-icons';
import { projectTreeEntries, PROJECT_TREE_PAGE_SIZE } from './projectTree';
import type { DirEntryInfo } from './fileBrowser';

type Props = {
  root: string;
  dir: string;
  files: boolean;
  onFile: (root: string, path: string) => void;
};

const DirectoryEntry = memo(function DirectoryEntry({ entry, root, files, onFile }: Omit<Props, 'dir'> & { entry: DirEntryInfo }) {
  const [open, setOpen] = useState(false);
  return <li>
    <button type="button" className="ks-project-entry" title={entry.path}
      aria-expanded={entry.isDir ? open : undefined}
      onClick={() => entry.isDir ? setOpen(value => !value) : onFile(root, entry.path)}>
      <Icon name={entry.isDir ? 'folder' : 'file-text'} size={15} />
      <span>{entry.name}</span>
    </button>
    {entry.isDir && open && <ProjectDirectory root={root} dir={entry.path} files={files} onFile={onFile} />}
  </li>;
});

const ProjectDirectory = memo(function ProjectDirectory({ root, dir, files, onFile }: Props) {
  const [entries, setEntries] = useState<DirEntryInfo[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [limit, setLimit] = useState(PROJECT_TREE_PAGE_SIZE);
  useEffect(() => {
    if (!files) return;
    let alive = true;
    setEntries(null);
    setError('');
    void invoke<unknown>('fs_list_dir', { dir }).then(projectTreeEntries).then(list => {
      if (alive) setEntries(list);
    }).catch(reason => {
      if (alive) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { alive = false; };
  }, [dir, files, attempt]);
  if (!files) return <p className="ks-project-status">File browsing is unavailable.</p>;
  if (error) return <p className="ks-project-status" role="alert">Could not load files. <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry</button></p>;
  if (!entries) return <p className="ks-project-status" role="status">Loading files…</p>;
  if (!entries.length) return <p className="ks-project-status">Empty folder</p>;
  return <ul className="ks-project-entries">
    {entries.slice(0, limit).map(entry => <DirectoryEntry key={entry.path} entry={entry} root={root} files={files} onFile={onFile} />)}
    {entries.length > limit && <li><button type="button" className="ks-project-more" onClick={() => setLimit(value => value + PROJECT_TREE_PAGE_SIZE)}>Show more</button></li>}
  </ul>;
});

export default ProjectDirectory;
