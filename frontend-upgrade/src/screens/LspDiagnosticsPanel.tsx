import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { sanitizeContextError, validateRelativePath, validateRepoCwd } from '../contextExplorer';
import { formatLspQuery, lspLocations, queryLsp, parseLspReport } from '../lspDiagnostics';
import type { LspLanguage, LspReport, LspSeverity, LspLocation, LspQueryAction } from '../lspDiagnostics';
import { createRequestGate } from '../governorEvals';
import { EmptyState, LoadingSkeleton } from '../UiStates';

export default function LspDiagnosticsPanel() {
  const [repo, setRepo] = useState('');
  const [query, setQuery] = useState(false);
  const [action, setAction] = useState<LspQueryAction>('definition');
  const [locations, setLocations] = useState<LspLocation[]>([]);
  const [lines, setLines] = useState<string[] | null>(null);
  const [lang, setLang] = useState<LspLanguage>('all');
  const [fileFilter, setFileFilter] = useState('');
  const [severity, setSeverity] = useState<LspSeverity>('all');
  const [report, setReport] = useState<LspReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const gate = useRef(createRequestGate());
  useEffect(() => () => gate.current.invalidate(), []);

  function clear() {
    setReport(null);
    setLines(null);
    setLocations([]);
    setError('');
  }

  async function run(form: HTMLFormElement) {
    if (loading) return;
    const token = gate.current.next();
    clear();
    setLoading(true);
    try {
      const repoCwd = validateRepoCwd(repo);
      if (query) {
        if (!repoCwd) throw new Error('Enter a trusted repository root.');
        const values = new FormData(form);
        const raw = await queryLsp(repoCwd, validateRelativePath(values.get('file')),
          Number(values.get('line') ?? 1) - 1, Number(values.get('column') ?? 1) - 1, action);
        if (gate.current.isCurrent(token)) {
          setLines(formatLspQuery(raw));
          setLocations(lspLocations(raw, repoCwd));
        }
        return;
      }
      const result = parseLspReport(await invoke<unknown>('harness_lsp_diagnostics', {
        repoCwd, lang, fileFilter: fileFilter.trim() || null, severityFilter: severity,
      }));
      if (gate.current.isCurrent(token)) setReport(result);
    } catch (reason) {
      if (gate.current.isCurrent(token)) setError(sanitizeContextError(reason) + (query ? ' Check that the matching language server is installed.' : ''));
    } finally {
      if (gate.current.isCurrent(token)) setLoading(false);
    }
  }

  return <div className="ctx-panel">
    <form className="kova-ops-panel ctx-form" aria-labelledby="ctx-lsp-heading" onSubmit={e => { e.preventDefault(); void run(e.currentTarget); }} onChange={clear}>
      <div className="kova-ops-head"><div>
        <h2 id="ctx-lsp-heading">Code diagnostics</h2>
        <p className="ops-hint">Run local Rust, TypeScript and Python checks for a trusted repository.</p>
      </div>
        <div className="kova-ops-row" role="group" aria-label="Diagnostic mode">
          {['Compiler checks', 'Language server'].map((label, i) =>
            <button key={label} type="button" disabled={loading} aria-pressed={query === Boolean(i)}
              className={`ops-btn ${query === Boolean(i) ? 'kova-ops-primary' : ''}`}
              onClick={() => { setQuery(Boolean(i)); clear(); }}>{label}</button>)}
        </div>
      </div>
      <div className="ctx-fields">
        <div className="kova-ops-field ctx-field--wide">
          <label htmlFor="ctx-lsp-repo">Repository root{!query && ' (optional)'}</label>
          <input id="ctx-lsp-repo" value={repo} maxLength={1024} disabled={loading} autoComplete="off" spellCheck={false}
            required={query} placeholder={query ? 'Trusted repository path' : 'Backend working directory'} onChange={e => { setRepo(e.target.value); clear(); }} />
        </div>
        {query ? <>
          <label className="kova-ops-field ctx-field--wide">Source file
            <input name="file" required disabled={loading} placeholder="src/main.ts" spellCheck={false} />
          </label>
          <label className="kova-ops-field">Query
            <select value={action} disabled={loading} onChange={e => setAction(e.target.value as LspQueryAction)}>
              <option value="definition">Definition</option>
              <option value="references">References</option>
              <option value="hover">Hover information</option>
              <option value="diagnostics">File diagnostics</option>
            </select>
          </label>
          {action !== 'diagnostics' && ['line', 'column'].map(field => <label key={field} className="kova-ops-field">
            {field === 'line' ? 'Line' : 'Column'}
            <input name={field} type="number" required min={1} max={4294967296} defaultValue="1" disabled={loading} />
          </label>)}
        </> : <>
        <div className="kova-ops-field">
          <label htmlFor="ctx-lsp-lang">Toolchain</label>
          <select id="ctx-lsp-lang" value={lang} disabled={loading}
            onChange={e => { setLang(e.target.value as LspLanguage); clear(); }}>
            <option value="all">Rust, TypeScript and Python</option>
            <option value="rust">Rust</option>
            <option value="ts">TypeScript</option>
            <option value="python">Python</option>
          </select>
        </div>
        <div className="kova-ops-field">
          <label htmlFor="ctx-lsp-file">File contains (optional)</label>
          <input id="ctx-lsp-file" value={fileFilter} maxLength={256} disabled={loading} placeholder="e.g. src/"
            onChange={e => { setFileFilter(e.target.value); clear(); }} />
        </div>
        <div className="kova-ops-field">
          <span id="ctx-lsp-severity">Severity</span>
          <div className="kova-ops-row" role="group" aria-labelledby="ctx-lsp-severity">
            {(['all', 'error', 'warning'] as const).map(item => <button key={item} type="button"
              className={`ops-btn ${severity === item ? 'kova-ops-primary' : ''}`} aria-pressed={severity === item}
              disabled={loading} onClick={() => { setSeverity(item); clear(); }}>{item}</button>)}
          </div>
        </div>
        </>}
      </div>
      <div className="kova-ops-row">
        <button type="submit" className="ops-btn ctx-primary" disabled={loading}>
          {loading ? 'Running…' : query ? 'Query language server' : 'Run diagnostics'}
        </button>
        <span className="ops-hint">{query ? 'Starts a local language server and reads the saved file. Line and column start at 1.' : 'Compiler checks run locally and may execute project build scripts.'}</span>
      </div>
    </form>
    {loading && <LoadingSkeleton label="Running checks…" count={3} variant="row" />}
    {error && <div className="ops-alert" role="alert">{error}</div>}
    {lines && <section className="kova-ops-panel ctx-form" aria-label="Language server results">
      <h2>Language server results</h2>
      {locations.map(loc => <button key={loc.path + ':' + loc.line + ':' + loc.column} type="button" className="ops-btn"
        onClick={() => window.dispatchEvent(new CustomEvent('kova:open-source', { detail: loc }))}>
        {loc.path}:{loc.line}:{loc.column}
      </button>)}
      {lines.length ? <pre className="ctx-code ctx-preview-code">{lines.join('\n')}</pre> :
        <p role="status">No results returned. The server may still be indexing.</p>}
      {lines.length === 100 && <small>Showing up to 100 results.</small>}
    </section>}
    {report && <section className="kova-ops-panel ctx-form" aria-labelledby="ctx-lsp-results">
      <div className="kova-ops-head">
        <h2 id="ctx-lsp-results">Diagnostic results</h2>
        <span className="kova-ops-badge">{report.errorCount} {report.errorCount === 1 ? 'error' : 'errors'} · {report.warningCount} {report.warningCount === 1 ? 'warning' : 'warnings'}</span>
      </div>
      <p className="ops-hint">Ran {report.toolsRun.join(', ') || 'no tools'}
        {report.toolsSkipped.length > 0 && ` · Skipped ${report.toolsSkipped.join(', ')}`}</p>
      {!report.toolsRun.length ? <p role="status">No matching compiler checks ran. Check the repository and installed toolchains.</p>
        : <>
        {!report.ok && !report.errorCount && <p role="status">A check failed without a visible error. Try clearing the filters.</p>}
        {report.diagnostics.length ? <ul className="ctx-issue-list">
          {report.diagnostics.map((d, i) => <li key={i} data-severity={d.severity}>
            <span className="ctx-line-chip">{d.severity}</span>
            <code>{d.file}:{d.line}:{d.column}</code>
            <span>{d.message}</span><small>{d.source}</small>
          </li>)}
        </ul> : <EmptyState title="No matching diagnostics" description="Try changing the filters to see more results." />}</>}
      {report.diagnostics.length === 500 && <p className="ops-hint">Showing up to 500 diagnostics.</p>}
    </section>}
  </div>;
}
