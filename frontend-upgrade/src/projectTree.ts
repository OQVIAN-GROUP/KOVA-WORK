import { parseDirEntries, type DirEntryInfo } from './fileBrowser.ts';

export const PROJECT_TREE_PAGE_SIZE = 200;

export function projectTreeEntries(value: unknown): DirEntryInfo[] {
  return parseDirEntries(value).filter(entry =>
    entry.name !== '.' && entry.name !== '..' && !/[\\/\0]/.test(entry.name)
  );
}
