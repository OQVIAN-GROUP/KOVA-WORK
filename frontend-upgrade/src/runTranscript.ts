import type { WorkIconName } from './screens/work-icons';

type ToolActivity = {
  name: string;
  running?: boolean;
  changed?: boolean;
};

const toolLabels: Record<string, [string, string, WorkIconName]> = {
  read_file: ['Reading', 'Read', 'file-text'],
  write_file: ['Writing', 'Wrote', 'pencil'],
  edit_file: ['Editing', 'Edited', 'pencil'],
  apply_patch: ['Editing', 'Edited', 'pencil'],
  run_command: ['Running', 'Ran', 'code'],
  start_preview: ['Starting preview', 'Started preview', 'laptop'],
  web_search: ['Searching', 'Searched', 'search'],
  web_fetch: ['Fetching', 'Fetched', 'external'],
  list_dir: ['Listing', 'Listed', 'folder'],
  search_text: ['Searching', 'Searched', 'search'],
};

export function toolActivityLabel({ name, running, changed }: ToolActivity, searching = false) {
  const key = searching ? 'web_search' : changed ? 'edit_file' : name;
  const fallback = name.replaceAll('_', ' ');
  const [present, past, icon] = Object.hasOwn(toolLabels, key) ? toolLabels[key] : [fallback, fallback, 'activity'] as const;
  return { label: running ? present : past, icon };
}

export function runClock(timestamp?: number, includeDate = false) {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return {
    dateTime: date.toISOString(),
    label: (includeDate ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' · ' : '')
      + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
}

export function completedAt(startedAt?: number, durationMs?: number): number | undefined {
  return startedAt && durationMs && Number.isFinite(durationMs) && durationMs > 0 ? startedAt + durationMs : undefined;
}

export function compactRunDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return '';
  const seconds = Math.floor(durationMs / 1000);
  if (seconds === 0) return '<1s';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function isPlainRunShortcut(event: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'repeat' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) {
  return !(event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey);
}

export function approvalShortcut(key: string, { visible, scoped, allowAcceptEdits }: {
  visible: boolean;
  scoped: boolean;
  allowAcceptEdits: boolean;
}): 'approve' | 'deny' | 'accept_edits' | null {
  if (!visible || !scoped) return null;
  switch (key.toLowerCase()) {
    case 'y': return 'approve';
    case 'n':
    case 'escape': return 'deny';
    case 'a': return allowAcceptEdits ? 'accept_edits' : null;
    default: return null;
  }
}
