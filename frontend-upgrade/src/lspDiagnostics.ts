import { validateRelativePath } from './contextExplorer.ts';

export type LspLanguage = 'all' | 'rust' | 'ts' | 'python';
export type LspSeverity = 'all' | 'error' | 'warning';
export type LspDiagnostic = {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source: 'rustc' | 'tsc' | 'ruff' | 'pyright';
};
export type LspReport = {
  ok: boolean;
  toolsRun: string[];
  toolsSkipped: string[];
  errorCount: number;
  warningCount: number;
  diagnostics: LspDiagnostic[];
};

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseLspReport(value: unknown): LspReport {
  const invalid = () => new Error('Malformed compiler diagnostics response.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const r = value as Record<string, unknown>;
  const tools = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 3 &&
    new Set(list).size === list.length && list.every(item => ['rustc', 'tsc', 'ruff', 'pyright', 'python'].includes(item));
  if (typeof r.ok !== 'boolean' || !tools(r.toolsRun) || !tools(r.toolsSkipped) ||
    r.toolsRun.some(tool => (r.toolsSkipped as string[]).includes(tool)) ||
    !count(r.errorCount) || !count(r.warningCount) || !Array.isArray(r.diagnostics) || r.diagnostics.length > 60) throw invalid();
  const diagnostics = r.diagnostics.map((item): LspDiagnostic => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid();
    const d = item as Record<string, unknown>;
    if (typeof d.file !== 'string' || !count(d.line) || d.line < 1 || !count(d.column) || d.column < 1 ||
      (d.severity !== 'error' && d.severity !== 'warning') ||
      (d.source !== 'rustc' && d.source !== 'tsc' && d.source !== 'ruff' && d.source !== 'pyright') ||
      typeof d.message !== 'string' || !d.message.trim() || d.message.length > 500 || d.message.includes('\0')) throw invalid();
    let file: string;
    try { file = validateRelativePath(d.file.replace(/\\/g, '/')); } catch { file = '[path]'; }
    return { file, line: d.line, column: d.column, severity: d.severity, message: d.message.trim(), source: d.source };
  });
  if (diagnostics.filter(d => d.severity === 'error').length !== r.errorCount ||
    diagnostics.filter(d => d.severity === 'warning').length !== r.warningCount ||
    (r.ok && r.errorCount > 0)) throw invalid();
  return { ok: r.ok, toolsRun: r.toolsRun, toolsSkipped: r.toolsSkipped,
    errorCount: r.errorCount, warningCount: r.warningCount, diagnostics };
}

export function formatLspQuery(data: unknown): string[] {
  if (!data || typeof data !== 'object' || !('result' in data)) throw new Error('Malformed language server response.');
  const result = data.result;
  const rows = result && typeof result === "object" ? ("diagnostics" in result ? result.diagnostics : "contents" in result ? result.contents : result) : result;
  return (Array.isArray(rows) ? rows : [rows]).slice(0, 100).map(item => {
    if (!item) return '';
    if (typeof item === 'string') return item;
    if (typeof item.value === 'string') return item.value;
    const pos = (item.range ?? item.targetSelectionRange)?.start;
    if (!count(pos?.line) || !count(pos?.character)) return '';
    return [item.uri ?? item.targetUri, `Line ${pos.line + 1}, column ${pos.character + 1}`, item.message]
      .filter(v => typeof v === 'string').join(' · ');
  }).filter(Boolean);
}

export type LspQueryAction = 'definition' | 'hover' | 'references' | 'diagnostics';
export type LspLocation = { path: string; line: number; column: number };

export async function queryLsp(repoCwd: string, filePath: string, line: number, character: number, action: LspQueryAction): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('harness_lsp_query', { repoCwd, filePath: validateRelativePath(filePath), line, character, action });
}

export function lspLocations(data: unknown, repo: string): LspLocation[] {
  if (!data || typeof data !== 'object' || !('result' in data)) return [];
  const result = data.result;
  const root = repo.replace(/\\/g, '/').replace(/\/$/, '');
  return (Array.isArray(result) ? result : [result]).slice(0, 100).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const uri = item.uri ?? item.targetUri;
    const pos = (item.range ?? item.targetSelectionRange)?.start;
    if (typeof uri !== 'string' || !uri.startsWith('file://') || !count(pos?.line) || !count(pos?.character)) return [];
    try {
      const path = decodeURIComponent(uri.slice(7)).replace(/\\/g, '/');
      if (!path.startsWith(root + '/')) return [];
      const relative = validateRelativePath(path.slice(root.length + 1));
      return [{ path: root + '/' + relative, line: pos.line + 1, column: pos.character + 1 }];
    } catch { return []; }
  });
}
