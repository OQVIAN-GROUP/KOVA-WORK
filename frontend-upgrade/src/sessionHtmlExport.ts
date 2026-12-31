export type HtmlExportToolCall = {
  name: string;
  summary?: string;
  ok?: boolean;
  output?: string;
  change?: { path: string; added: number; removed: number; diff: string };
};

export type HtmlExportTurn = {
  prompt: string;
  text?: string;
  thinking?: string;
  toolCalls?: HtmlExportToolCall[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    costUsd?: number;
  };
};

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function scrubHtmlExportSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{12,})\b/g, '[REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED]')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?)[^\s"'<>;,]{8,}/gi, '$1[REDACTED]');
}

function highlightCode(code: string): string {
  const safe = scrubHtmlExportSecrets(code);
  return safe.split(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|function|return|import|from|export|if|else|class|async|await|def|fn|pub|struct|use)\b|\b\d+(?:\.\d+)?\b)/g)
    .map((part, i) => i % 2 ? `<span class="syntax-${/^["']/.test(part) ? 'string' : /^\d/.test(part) ? 'number' : 'keyword'}">${escapeHtml(part)}</span>` : escapeHtml(part)).join('');
}

function renderText(text: string): string {
  return text.split(/```[^\n]*\n([\s\S]*?)```/g)
    .map((part, i) => i % 2 ? `<pre><code>${highlightCode(part)}</code></pre>` : `<div class="prose">${escapeHtml(scrubHtmlExportSecrets(part))}</div>`).join('');
}

function renderDiffHtml(diff: string): string {
  return scrubHtmlExportSecrets(diff)
    .split(/\r?\n/)
    .map(line => {
      const escaped = escapeHtml(line || ' ');
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return `<div class="diff-line diff-add">${escaped}</div>`;
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return `<div class="diff-line diff-del">${escaped}</div>`;
      }
      if (line.startsWith('@@')) {
        return `<div class="diff-line diff-hunk">${escaped}</div>`;
      }
      return `<div class="diff-line">${escaped}</div>`;
    })
    .join('');
}

export function buildStandaloneSessionHtml(title: string, turns: HtmlExportTurn[]): string {
  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  let totalCost = 0;

  const bodyHtml = turns
    .map((turn, idx) => {
      totalIn += turn.usage?.inputTokens ?? 0;
      totalOut += turn.usage?.outputTokens ?? 0;
      totalCache += turn.usage?.cacheReadTokens ?? 0;
      totalCost += turn.usage?.costUsd ?? 0;

      const promptHtml = escapeHtml(scrubHtmlExportSecrets(turn.prompt || ''));
      const thinkingHtml = turn.thinking?.trim()
        ? `<details class="drawer"><summary>Reasoning</summary><pre>${escapeHtml(scrubHtmlExportSecrets(turn.thinking))}</pre></details>`
        : '';
      const toolsHtml = (turn.toolCalls ?? [])
        .map(tc => {
          const badge = tc.ok === false ? 'fail' : 'ok';
          const label = escapeHtml(scrubHtmlExportSecrets(tc.summary || tc.name));
          const outputBlock = tc.output
            ? `<pre>${escapeHtml(scrubHtmlExportSecrets(tc.output))}</pre>`
            : '';
          const diffBlock = tc.change?.diff
            ? `<div class="diff-head">${escapeHtml(scrubHtmlExportSecrets(tc.change.path))} (+${tc.change.added} / −${tc.change.removed})</div><div class="diff-box">${renderDiffHtml(tc.change.diff)}</div>`
            : '';
          return `<details class="drawer tool-${badge}"><summary>${escapeHtml(scrubHtmlExportSecrets(tc.name))}: ${label}</summary>${diffBlock}${outputBlock}</details>`;
        })
        .join('');
      const replyHtml = turn.text?.trim()
        ? `<div class="reply">${renderText(turn.text)}</div>`
        : '';

      return `<section class="turn">
  <div class="turn-meta">Turn ${idx + 1}</div>
  <div class="prompt">${promptHtml}</div>
  ${thinkingHtml}
  ${toolsHtml}
  ${replyHtml}
</section>`;
    })
    .join('\n');

  const safeTitle = escapeHtml(scrubHtmlExportSecrets(title || 'KOVA Session'));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 24px; background: Canvas; color: CanvasText; line-height: 1.5; }
  main { max-width: 920px; margin: 0 auto; }
  header { border-bottom: 1px solid color-mix(in srgb, CanvasText 15%, transparent); padding-bottom: 14px; margin-bottom: 24px; }
  h1 { margin: 0 0 6px; font-size: 1.35rem; }
  .stats { font-size: 0.85rem; opacity: 0.75; }
  .turn { margin-bottom: 24px; padding: 16px; border: 1px solid color-mix(in srgb, CanvasText 12%, transparent); border-radius: 10px; }
  .turn-meta { font-size: 0.75rem; opacity: 0.6; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.05em; }
  .prompt { font-weight: 600; margin-bottom: 10px; white-space: pre-wrap; }
  pre { margin: 8px 0 0; padding: 10px; overflow-x: auto; border-radius: 6px; background: color-mix(in srgb, CanvasText 6%, transparent); font-size: 0.82rem; white-space: pre-wrap; word-break: break-word; }
  .drawer { margin: 8px 0; border: 1px solid color-mix(in srgb, CanvasText 12%, transparent); border-radius: 6px; padding: 6px 10px; }
  .drawer summary { cursor: pointer; font-size: 0.85rem; }
  .diff-head { font-size: 0.8rem; font-weight: 600; margin-top: 8px; }
  .diff-box { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; margin-top: 4px; border-radius: 6px; overflow: hidden; }
  .diff-line { padding: 1px 8px; white-space: pre-wrap; }
  .diff-add { background: color-mix(in srgb, #22c55e 18%, transparent); }
  .diff-del { background: color-mix(in srgb, #ef4444 18%, transparent); }
  .prose { white-space: pre-wrap; }
  .syntax-string { color: #16a078; }
  .syntax-number { color: #c07b30; }
  .syntax-keyword { color: #668bf0; }
  .diff-hunk { background: color-mix(in srgb, #3b82f6 16%, transparent); }
</style>
</head>
<body>
<main>
  <header>
    <h1>${safeTitle}</h1>
    <div class="stats">${turns.length} turn(s) · ${totalIn.toLocaleString()} input · ${totalOut.toLocaleString()} output · ${totalCache.toLocaleString()} cache read tokens${totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : ''}</div>
  </header>
  ${bodyHtml}
</main>
</body>
</html>`;
}

export function downloadStandaloneHtml(filename: string, html: string): void {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'kova-session';
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName.endsWith('.html') ? safeName : `${safeName}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
