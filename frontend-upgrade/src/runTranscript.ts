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
  multi_edit: ['Editing', 'Edited', 'pencil'],
  apply_patch: ['Editing', 'Edited', 'pencil'],
  run_command: ['Running', 'Ran', 'code'],
  start_preview: ['Starting preview', 'Started preview', 'laptop'],
  web_search: ['Searching', 'Searched', 'search'],
  web_fetch: ['Fetching', 'Fetched', 'external'],
  list_dir: ['Listing', 'Listed', 'folder'],
  search_text: ['Searching', 'Searched', 'search'],
  glob_files: ['Searching', 'Searched', 'search'],
  memory_save: ['Saving memory', 'Saved memory', 'sparkle'],
  memory_note_save: ['Saving note', 'Saved note', 'file-text'],
  memory_recall: ['Recalling memory', 'Recalled memory', 'search'],
  session_search: ['Searching sessions', 'Searched sessions', 'search'],
  create_skill: ['Creating skill', 'Created skill', 'sparkle'],
  install_skill: ['Installing skill', 'Installed skill', 'plus'],
};

export type ToolActivitySummaryInput = {
  name: string;
  summary?: string;
  running?: boolean;
  change?: { path: string } | null;
};

function shortBasename(raw?: string): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^['"`]|['"`]$/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function summarizeTurnToolActivity(toolCalls?: readonly ToolActivitySummaryInput[]): string {
  if (!toolCalls || toolCalls.length === 0) return 'Activity';

  const active = [...toolCalls].reverse().find(tc => tc.running);
  if (active) {
    const { label } = toolActivityLabel({ name: active.name, running: true, changed: Boolean(active.change) });
    const detail = active.change?.path
      ? shortBasename(active.change.path)
      : (active.summary ?? '').trim();
    const shortDetail = detail.length > 56 ? `${detail.slice(0, 55)}…` : detail;
    return shortDetail && shortDetail !== active.name ? `${label} (${shortDetail})` : `${label}…`;
  }

  const exploredFiles = new Set<string>();
  let exploredCount = 0;
  const editedFiles = new Set<string>();
  let editedCount = 0;
  const commands: string[] = [];
  let webCount = 0;
  let otherCount = 0;

  for (const tc of toolCalls) {
    if (tc.change?.path || tc.name === 'edit_file' || tc.name === 'multi_edit' || tc.name === 'write_file' || tc.name === 'apply_patch') {
      editedCount += 1;
      const base = shortBasename(tc.change?.path ?? tc.summary);
      if (base) editedFiles.add(base);
    } else if (tc.name === 'read_file' || tc.name === 'search_text' || tc.name === 'glob_files' || tc.name === 'list_dir') {
      exploredCount += 1;
      if (tc.name === 'read_file') {
        const base = shortBasename(tc.summary);
        if (base) exploredFiles.add(base);
      }
    } else if (tc.name === 'run_command') {
      const cmd = (tc.summary ?? '').trim();
      commands.push(cmd.length > 44 ? `${cmd.slice(0, 43)}…` : cmd);
    } else if (tc.name === 'web_search' || tc.name === 'web_fetch') {
      webCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const parts: string[] = [];
  if (exploredCount > 0) {
    const names = Array.from(exploredFiles);
    const n = names.length > 0 ? names.length : exploredCount;
    const suffix = names.length > 0 && names.length <= 2 ? ` (${names.join(', ')})` : '';
    parts.push(`Explored ${n} ${n === 1 ? 'file' : 'files'}${suffix}`);
  }
  if (editedCount > 0) {
    const names = Array.from(editedFiles);
    const n = names.length > 0 ? names.length : editedCount;
    const suffix = names.length > 0 && names.length <= 2 ? ` (${names.join(', ')})` : '';
    parts.push(`Edited ${n} ${n === 1 ? 'file' : 'files'}${suffix}`);
  }
  if (commands.length === 1 && commands[0]) {
    parts.push(`Ran (${commands[0]})`);
  } else if (commands.length > 0) {
    parts.push(`Ran ${commands.length} ${commands.length === 1 ? 'command' : 'commands'}`);
  }
  if (webCount > 0) {
    parts.push(webCount === 1 ? 'Searched web' : `Searched web (${webCount})`);
  }
  if (otherCount > 0) {
    parts.push(`Used ${otherCount} ${otherCount === 1 ? 'tool' : 'tools'}`);
  }
  return parts.length > 0 ? parts.join(' · ') : `${toolCalls.length} tool ${toolCalls.length === 1 ? 'call' : 'calls'}`;
}

export type ToolSummarySegment = {
  verb: string;
  count?: string;
  detail?: string;
};

export function summarizeTurnToolSegments(toolCalls?: readonly ToolActivitySummaryInput[]): ToolSummarySegment[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const active = [...toolCalls].reverse().find(tc => tc.running);
  if (active) {
    const { label } = toolActivityLabel({ name: active.name, running: true, changed: Boolean(active.change) });
    const detail = active.change?.path
      ? shortBasename(active.change.path)
      : (active.summary ?? '').trim();
    const shortDetail = detail.length > 56 ? `${detail.slice(0, 55)}…` : detail;
    return [{ verb: label, detail: shortDetail && shortDetail !== active.name ? shortDetail : undefined }];
  }

  const editedFiles = new Set<string>();
  let editedCount = 0;
  let cmdCount = 0;
  let readCount = 0;
  let shellCount = 0;
  let webCount = 0;

  for (const tc of toolCalls) {
    if (tc.change?.path || tc.name === 'edit_file' || tc.name === 'multi_edit' || tc.name === 'write_file' || tc.name === 'apply_patch') {
      editedCount += 1;
      const base = shortBasename(tc.change?.path ?? tc.summary);
      if (base) editedFiles.add(base);
    } else if (tc.name === 'run_command') {
      cmdCount += 1;
    } else if (tc.name === 'read_file' || tc.name === 'search_text' || tc.name === 'glob_files' || tc.name === 'list_dir') {
      readCount += 1;
    } else if (tc.name === 'bg_start' || tc.name === 'bg_stop' || tc.name === 'bg_logs') {
      shellCount += 1;
    } else if (tc.name === 'web_search' || tc.name === 'web_fetch') {
      webCount += 1;
    }
  }

  const segs: ToolSummarySegment[] = [];
  if (editedCount > 0) {
    const n = editedFiles.size > 0 ? editedFiles.size : editedCount;
    segs.push({ verb: 'Edited', count: `${n} ${n === 1 ? 'file' : 'files'}` });
  }
  if (cmdCount > 0) {
    segs.push({ verb: 'Ran', count: `${cmdCount} ${cmdCount === 1 ? 'command' : 'commands'}` });
  }
  if (readCount > 0) {
    segs.push({ verb: 'Read', count: `${readCount} ${readCount === 1 ? 'file' : 'files'}` });
  }
  if (shellCount > 0) {
    segs.push({ verb: 'Finished', count: `${shellCount} ${shellCount === 1 ? 'shell' : 'shells'}` });
  }
  if (webCount > 0) {
    segs.push({ verb: 'Searched', count: `${webCount} ${webCount === 1 ? 'page' : 'pages'}` });
  }
  return segs;
}

export type ToolLanguageBadge = {
  code: string;
  label: string;
  color: string;
};

export function detectToolLanguage(name: string, pathOrCmd?: string): ToolLanguageBadge | null {
  const raw = (pathOrCmd ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (name === 'run_command') {
    if (/(^|\s)(python3?|pytest|pip3?|uv)(\s|$)/.test(raw)) return { code: 'PY', label: 'Python', color: '#3776ab' };
    if (/(^|\s)(cargo|rustc|rustup)(\s|$)/.test(raw)) return { code: 'RS', label: 'Rust', color: '#dea584' };
    if (/(^|\s)(tsc|tsx|vitest)(\s|$)/.test(raw)) return { code: 'TS', label: 'TypeScript', color: '#3178c6' };
    if (/(^|\s)(node|npm|npx|pnpm|bun|vite|jest)(\s|$)/.test(raw)) return { code: 'JS', label: 'JavaScript', color: '#eab308' };
    if (/(^|\s)go(\s|$)/.test(raw)) return { code: 'GO', label: 'Go', color: '#00add8' };
    if (/(^|\s)git(\s|$)/.test(raw)) return { code: 'GIT', label: 'Git', color: '#f05032' };
    if (/(^|\s)(powershell|pwsh)(\s|$)/.test(raw)) return { code: 'PS1', label: 'PowerShell', color: '#2563eb' };
    if (/(^|\s)(bash|sh|zsh|rg|grep|find|ls|sed|awk|curl)(\s|$)/.test(raw)) return { code: 'SH', label: 'Shell', color: '#4eaa25' };
    return null;
  }
  const cleanPath = raw.split(/[?#]/)[0];
  if (cleanPath.endsWith('.py')) return { code: 'PY', label: 'Python', color: '#3776ab' };
  if (cleanPath.endsWith('.rs')) return { code: 'RS', label: 'Rust', color: '#dea584' };
  if (cleanPath.endsWith('.ts') || cleanPath.endsWith('.tsx')) return { code: 'TS', label: 'TypeScript', color: '#3178c6' };
  if (cleanPath.endsWith('.js') || cleanPath.endsWith('.jsx') || cleanPath.endsWith('.mjs') || cleanPath.endsWith('.cjs')) return { code: 'JS', label: 'JavaScript', color: '#eab308' };
  if (cleanPath.endsWith('.go')) return { code: 'GO', label: 'Go', color: '#00add8' };
  if (cleanPath.endsWith('.css') || cleanPath.endsWith('.scss')) return { code: 'CSS', label: 'CSS', color: '#38bdf8' };
  if (cleanPath.endsWith('.html') || cleanPath.endsWith('.htm')) return { code: 'HTML', label: 'HTML', color: '#e34c26' };
  if (cleanPath.endsWith('.json')) return { code: 'JSON', label: 'JSON', color: '#a1a1aa' };
  if (cleanPath.endsWith('.yml') || cleanPath.endsWith('.yaml')) return { code: 'YML', label: 'YAML', color: '#f43f5e' };
  if (cleanPath.endsWith('.sql')) return { code: 'SQL', label: 'SQL', color: '#f59e0b' };
  if (cleanPath.endsWith('.md')) return { code: 'MD', label: 'Markdown', color: '#94a3b8' };
  if (cleanPath.endsWith('.toml')) return { code: 'TOML', label: 'TOML', color: '#9c4221' };
  if (cleanPath.endsWith('.ps1')) return { code: 'PS1', label: 'PowerShell', color: '#2563eb' };
  if (cleanPath.endsWith('.sh') || cleanPath.endsWith('.bash')) return { code: 'SH', label: 'Shell', color: '#4eaa25' };
  return null;
}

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
