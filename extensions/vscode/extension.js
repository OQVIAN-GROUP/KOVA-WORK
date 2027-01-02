'use strict';

const vscode = require('vscode');
const { spawn } = require('child_process');
const path = require('path');
const { AcpClient, classifyDiffLines, diffSummary } = require('./acpClient');

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('kova');
  return {
    binaryPath: cfg.get('binaryPath', 'kova') || 'kova',
    provider: cfg.get('provider', 'openai-api') || 'openai-api',
    model: cfg.get('model', '') || '',
    permissionMode: cfg.get('permissionMode', 'plan') || 'plan',
    effort: cfg.get('effort', 'auto') || 'auto',
    acpArgs: cfg.get('acpArgs', ['acp']),
  };
}

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) return folders[0].uri.fsPath;
  const active = vscode.window.activeTextEditor;
  if (active) return path.dirname(active.document.uri.fsPath);
  return process.cwd();
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function renderDiffHtml(diff, filePath) {
  const summary = diffSummary(diff);
  const rows = classifyDiffLines(diff)
    .map((line) => `<span class="diff-line diff-${line.kind}">${escapeHtml(line.text || ' ')}</span>`)
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body { background: #0f1115; color: #e6e8ef; font-family: var(--vscode-font-family, sans-serif); padding: 14px; }
    .meta { margin-bottom: 10px; color: #9aa4b2; }
    pre.diff { background: #131720; border: 1px solid #2a3140; border-radius: 6px; padding: 12px; overflow: auto; line-height: 1.45; }
    .diff-line { display: block; white-space: pre; }
    .diff-add { color: #7ee787; background: rgba(46,160,67,.14); }
    .diff-remove { color: #ffa198; background: rgba(248,81,73,.14); }
    .diff-hunk { color: #79c0ff; }
    .diff-meta { color: #8b949e; }
  </style></head><body>
    <div class="meta"><strong>${escapeHtml(filePath || 'Diff preview')}</strong> · +${summary.added} / -${summary.removed}</div>
    <pre class="diff">${rows}</pre>
  </body></html>`;
}

class KovaChatProvider {
  constructor(context, outputChannel) {
    this.context = context;
    this.outputChannel = outputChannel;
    this.view = null;
    this.client = null;
    this.sessionId = null;
    this.running = false;
    this.messages = [];
    this.toolCalls = [];
    this.approvals = [];
    this.diffs = [];
    this.error = '';
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg) => this.handleMessage(msg));
    webviewView.onDidDispose(() => { this.view = null; });
    this.postState();
  }

  getHtml(webview) {
    const n = nonce();
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${n}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root { color-scheme: var(--vscode-color-scheme, dark); }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); margin: 0; padding: 0; display: flex; flex-direction: column; height: 100vh; }
  header { display: flex; gap: 6px; align-items: center; padding: 8px; border-bottom: 1px solid var(--vscode-panel-border); flex-wrap: wrap; }
  header .title { font-weight: 600; margin-right: auto; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; border-radius: 4px; padding: 4px 9px; cursor: pointer; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.danger { background: #b62324; color: #fff; }
  button:disabled { opacity: .45; cursor: default; }
  #messages { flex: 1; overflow: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .msg { padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
  .msg.user { background: var(--vscode-input-background); align-self: flex-end; max-width: 92%; }
  .msg.assistant { background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }
  .tool { font-size: 12px; border-left: 3px solid #3b82f6; padding: 5px 8px; background: var(--vscode-editorWidget-background); }
  .tool.completed { border-left-color: #22c55e; }
  .tool.failed { border-left-color: #ef4444; }
  .tool .status { color: var(--vscode-descriptionForeground); margin-left: 6px; }
  .approval { border: 1px solid #f59e0b; border-radius: 6px; padding: 8px; background: rgba(245,158,11,.1); }
  .approval .row { display: flex; gap: 6px; margin-top: 6px; }
  .diff-card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 7px; font-size: 12px; }
  .diff-card .row { display: flex; align-items: center; gap: 6px; }
  .diff-preview { background: #131720; border-radius: 4px; padding: 6px; max-height: 180px; overflow: auto; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; }
  .diff-line { display: block; white-space: pre; }
  .diff-add { color: #7ee787; }
  .diff-remove { color: #ffa198; }
  .diff-hunk { color: #79c0ff; }
  .diff-meta { color: #8b949e; }
  footer { border-top: 1px solid var(--vscode-panel-border); padding: 8px; display: flex; flex-direction: column; gap: 6px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 58px; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 6px; font-family: inherit; }
  .steer-row { display: flex; gap: 6px; }
  .steer-row input { flex: 1; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 4px 6px; }
  .error { color: #f87171; font-size: 12px; padding: 0 10px; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 11px; }
</style>
</head>
<body>
  <header>
    <span class="title">KOVA ACP</span>
    <span id="status" class="hint">idle</span>
    <button id="newSession" class="secondary">New</button>
    <button id="cancel" class="danger" disabled>Cancel</button>
  </header>
  <div id="error" class="error"></div>
  <div id="messages"></div>
  <footer>
    <textarea id="prompt" placeholder="Ask KOVA…  (Ctrl/Cmd+Enter to send, /new to reset)"></textarea>
    <div class="row" style="display:flex;gap:6px;align-items:center">
      <button id="send">Send</button>
      <span class="hint">Streaming replies, tool status, approvals & diffs appear live.</span>
    </div>
    <div class="steer-row">
      <input id="steerText" placeholder="Steer the running turn…" />
      <button id="steer" class="secondary" disabled>Steer</button>
    </div>
  </footer>
  <script nonce="${n}">
    const vscode = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const diffHtml = (diff) => String(diff || '').split(/\\r?\\n/).map((line) => {
      let kind = 'context';
      if (line.startsWith('+++') || line.startsWith('---')) kind = 'meta';
      else if (line.startsWith('@@')) kind = 'hunk';
      else if (line.startsWith('+')) kind = 'add';
      else if (line.startsWith('-')) kind = 'remove';
      return '<span class="diff-line diff-' + kind + '">' + esc(line || ' ') + '</span>';
    }).join('');

    function render(state) {
      $('status').textContent = state.running ? 'running' : (state.sessionId ? 'connected' : 'idle');
      $('cancel').disabled = !state.running;
      $('steer').disabled = !state.running;
      $('error').textContent = state.error || '';
      const root = $('messages');
      const parts = [];
      for (const m of state.messages || []) {
        parts.push('<div class="msg ' + esc(m.role) + '">' + esc(m.text) + '</div>');
      }
      for (const t of state.toolCalls || []) {
        parts.push('<div class="tool ' + esc(t.status || '') + '"><strong>' + esc(t.title || 'tool') + '</strong><span class="status">' + esc(t.status || '') + '</span></div>');
      }
      for (const d of state.diffs || []) {
        parts.push('<div class="diff-card"><div class="row"><strong>' + esc(d.path || 'diff') + '</strong><span class="hint">+' + (d.added || 0) + ' / -' + (d.removed || 0) + '</span><button class="secondary" data-preview="' + esc(d.id) + '">Preview diff</button></div><div class="diff-preview">' + diffHtml(d.diff) + '</div></div>');
      }
      for (const a of state.approvals || []) {
        parts.push('<div class="approval"><div><strong>Approval required:</strong> ' + esc(a.toolName || 'tool') + '</div><div class="hint">' + esc(a.summary || '') + '</div><div class="hint">' + esc(a.args || '') + '</div><div class="row"><button data-approve="allow_once" data-call="' + esc(a.callId) + '">Allow once</button><button class="secondary" data-approve="allow_session" data-call="' + esc(a.callId) + '">Allow edits</button><button class="danger" data-approve="deny" data-call="' + esc(a.callId) + '">Deny</button></div></div>');
      }
      root.innerHTML = parts.join('');
      root.scrollTop = root.scrollHeight;
    }

    $('send').addEventListener('click', () => {
      const text = $('prompt').value.trim();
      if (!text) return;
      if (text === '/new') { vscode.postMessage({ type: 'newSession' }); $('prompt').value = ''; return; }
      $('prompt').value = '';
      vscode.postMessage({ type: 'send', text });
    });
    $('prompt').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('send').click(); }
      if (e.key === 'Escape' && !$('cancel').disabled) { e.preventDefault(); $('cancel').click(); }
    });
    $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    $('newSession').addEventListener('click', () => vscode.postMessage({ type: 'newSession' }));
    $('steer').addEventListener('click', () => {
      const text = $('steerText').value.trim();
      if (!text) return;
      $('steerText').value = '';
      vscode.postMessage({ type: 'steer', text });
    });
    $('steerText').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('steer').click(); } });
    document.addEventListener('click', (e) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const decision = target.getAttribute('data-approve');
      if (decision) { vscode.postMessage({ type: 'approve', callId: target.getAttribute('data-call'), decision }); return; }
      const previewId = target.getAttribute('data-preview');
      if (previewId) { vscode.postMessage({ type: 'previewDiff', id: previewId }); }
    });
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'state') render(msg.state);
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  postState() {
    if (!this.view) return;
    this.view.webview.postMessage({
      type: 'state',
      state: {
        sessionId: this.sessionId,
        running: this.running,
        messages: this.messages,
        toolCalls: this.toolCalls,
        approvals: this.approvals,
        diffs: this.diffs.slice(-12),
        error: this.error,
      },
    });
  }

  async ensureSession() {
    if (this.client && this.sessionId) return this.sessionId;
    if (this.client) {
      try { this.client.close(); } catch {}
      this.client = null;
    }
    const cfg = getConfig();
    if (!Array.isArray(cfg.acpArgs) || cfg.acpArgs.length === 0) cfg.acpArgs = ['acp'];
    this.client = new AcpClient({ command: cfg.binaryPath, args: cfg.acpArgs, cwd: getWorkspaceRoot() });
    this.client.on('update', (params) => this.handleAcpUpdate(params));
    this.client.on('stderr', (text) => this.outputChannel.append(text));
    this.client.on('exit', ({ code, signal }) => {
      this.running = false;
      if (code !== 0 && code !== null) this.error = `kova acp exited (code=${code}, signal=${signal || 'none'})`;
      this.postState();
    });
    this.client.start();
    await this.client.initialize({});
    const res = await this.client.newSession({
      cwd: getWorkspaceRoot(),
      provider: cfg.provider,
      model: cfg.model || undefined,
      permissionMode: cfg.permissionMode,
      effort: cfg.effort && cfg.effort !== 'auto' ? cfg.effort : undefined,
    });
    this.sessionId = res.sessionId;
    this.outputChannel.appendLine(`[acp] new session ${this.sessionId}`);
    return this.sessionId;
  }

  handleAcpUpdate(params) {
    const sid = params && params.sessionId;
    if (sid && this.sessionId && sid !== this.sessionId) return;
    const update = params && params.update ? params.update : {};
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = update.content && typeof update.content.text === 'string' ? update.content.text : '';
        if (!text) break;
        const last = this.messages[this.messages.length - 1];
        if (last && last.role === 'assistant' && last.streaming) last.text += text;
        else this.messages.push({ role: 'assistant', text, streaming: true });
        break;
      }
      case 'tool_call_update': {
        const id = update.toolCallId || `tool-${Date.now()}`;
        const existing = this.toolCalls.find((t) => t.id === id);
        const entry = existing || { id, title: '', status: 'in_progress' };
        entry.title = update.title || entry.title || 'tool';
        entry.status = update.status || entry.status;
        if (!existing) this.toolCalls.push(entry);
        if (Array.isArray(update.content)) {
          for (const item of update.content) {
            if (item && item.type === 'diff' && typeof item.diff === 'string') {
              const diffId = `${id}:${item.path || 'file'}`;
              const summary = diffSummary(item.diff);
              if (!this.diffs.some((d) => d.id === diffId)) {
                this.diffs.push({
                  id: diffId,
                  path: item.path || entry.title || 'file',
                  diff: item.diff,
                  added: item.added ?? summary.added,
                  removed: item.removed ?? summary.removed,
                });
              }
            }
          }
        }
        break;
      }
      case 'permission_request': {
        const callId = update.callId;
        if (!callId) break;
        if (!this.approvals.some((a) => a.callId === callId)) {
          this.approvals.push({
            callId,
            toolName: update.toolName || 'tool',
            summary: update.summary || '',
            args: update.args || '',
          });
        }
        break;
      }
      default:
        break;
    }
    this.postState();
  }

  async handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    this.error = '';
    try {
      if (msg.type === 'ready') {
        this.postState();
        return;
      }
      if (msg.type === 'send') {
        const text = String(msg.text || '').trim();
        if (!text || this.running) return;
        const sessionId = await this.ensureSession();
        this.messages.forEach((m) => { m.streaming = false; });
        this.messages.push({ role: 'user', text });
        this.running = true;
        this.approvals = [];
        this.postState();
        try {
          await this.client.prompt(sessionId, text);
        } finally {
          this.running = false;
          this.messages.forEach((m) => { m.streaming = false; });
          this.postState();
        }
        return;
      }
      if (msg.type === 'cancel') {
        if (this.sessionId && this.client) {
          await this.client.cancel(this.sessionId);
          this.running = false;
          this.postState();
        }
        return;
      }
      if (msg.type === 'steer') {
        const text = String(msg.text || '').trim();
        if (!text) return;
        const sessionId = await this.ensureSession();
        await this.client.steer(sessionId, text);
        this.messages.push({ role: 'user', text: `↳ steer: ${text}` });
        this.postState();
        return;
      }
      if (msg.type === 'approve') {
        if (!this.sessionId || !this.client) return;
        await this.client.approve(this.sessionId, String(msg.callId || ''), String(msg.decision || 'deny'));
        this.approvals = this.approvals.filter((a) => a.callId !== msg.callId);
        this.postState();
        return;
      }
      if (msg.type === 'newSession') {
        if (this.client) {
          try { this.client.close(); } catch {}
        }
        this.client = null;
        this.sessionId = null;
        this.running = false;
        this.messages = [];
        this.toolCalls = [];
        this.approvals = [];
        this.diffs = [];
        await this.ensureSession();
        this.postState();
        return;
      }
      if (msg.type === 'previewDiff') {
        const item = this.diffs.find((d) => d.id === msg.id);
        if (item) showDiffPreview(item.path, item.diff);
      }
    } catch (err) {
      this.error = err && err.message ? err.message : String(err);
      this.running = false;
      this.postState();
    }
  }

  focus() {
    if (this.view) this.view.show(true);
  }

  dispose() {
    if (this.client) {
      try { this.client.close(); } catch {}
      this.client = null;
    }
    this.sessionId = null;
  }
}

function showDiffPreview(filePath, diff) {
  const panel = vscode.window.createWebviewPanel(
    'kova.diffPreview',
    `KOVA Diff: ${path.basename(String(filePath || 'preview'))}`,
    vscode.ViewColumn.Beside,
    { enableScripts: false }
  );
  panel.webview.html = renderDiffHtml(diff, filePath);
}

// Legacy CLI commands remain for quick one-shot runs.
function runKova(args, cwd, outputChannel, title) {
  const { binaryPath } = getConfig();
  outputChannel.show(true);
  outputChannel.appendLine(`\n=== ${title} ===`);
  outputChannel.appendLine(`> ${binaryPath} ${args.join(' ')}`);
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `KOVA: ${title}`, cancellable: true },
    (progress, token) => new Promise((resolve) => {
      const proc = spawn(binaryPath, args, { cwd, env: process.env });
      token.onCancellationRequested(() => {
        proc.kill('SIGTERM');
        outputChannel.appendLine('\n[cancelled]');
      });
      let stdoutBuf = '';
      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'tool' && ev.summary) outputChannel.appendLine(`[tool] ${ev.summary}`);
            else if (ev.type === 'final' && typeof ev.text === 'string') outputChannel.appendLine(ev.text);
            else if (ev.type === 'error' && ev.error) outputChannel.appendLine(`[error] ${ev.error}`);
            else if (typeof ev.text === 'string' && ev.text.trim()) outputChannel.appendLine(ev.text);
            else outputChannel.appendLine(line);
          } catch {
            outputChannel.appendLine(line);
          }
        }
      });
      proc.stderr.on('data', (chunk) => outputChannel.append(chunk.toString()));
      proc.on('error', (err) => {
        outputChannel.appendLine(`[spawn error] ${err.message}`);
        vscode.window.showErrorMessage(`KOVA failed to start '${binaryPath}': ${err.message}`);
        resolve();
      });
      proc.on('close', (code) => {
        if (stdoutBuf.trim()) outputChannel.appendLine(stdoutBuf.trim());
        outputChannel.appendLine(`[exit ${code}]`);
        progress.report({ increment: 100 });
        resolve();
      });
    })
  );
}

function buildRunArgs(prompt, cwd) {
  const { provider, model, permissionMode } = getConfig();
  const args = ['run', '--cwd', cwd, '--provider', provider, '--permission-mode', permissionMode, '--json'];
  if (model) args.push('--model', model);
  args.push(prompt);
  return args;
}

function activate(context) {
  const outputChannel = vscode.window.createOutputChannel('KOVA');
  const chatProvider = new KovaChatProvider(context, outputChannel);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('kova.chatView', chatProvider),
    vscode.commands.registerCommand('kova.openChat', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.kova');
      chatProvider.focus();
    }),
    vscode.commands.registerCommand('kova.newSession', async () => {
      await chatProvider.handleMessage({ type: 'newSession' });
    }),
    vscode.commands.registerCommand('kova.cancelRun', async () => {
      await chatProvider.handleMessage({ type: 'cancel' });
    }),
    vscode.commands.registerCommand('kova.steerRun', async () => {
      const text = await vscode.window.showInputBox({ prompt: 'Steer the running KOVA turn' });
      if (text) await chatProvider.handleMessage({ type: 'steer', text });
    }),
    vscode.commands.registerCommand('kova.previewDiff', () => {
      const item = chatProvider.diffs[chatProvider.diffs.length - 1];
      if (!item) {
        vscode.window.showInformationMessage('No KOVA diff preview available yet.');
        return;
      }
      showDiffPreview(item.path, item.diff);
    }),
    vscode.commands.registerCommand('kova.runTask', async () => {
      const prompt = await vscode.window.showInputBox({
        prompt: 'Enter a task for KOVA',
        placeHolder: 'e.g. Explain this repository or fix failing tests',
      });
      if (prompt) await chatProvider.handleMessage({ type: 'send', text: prompt });
      await vscode.commands.executeCommand('workbench.view.extension.kova');
    }),
    vscode.commands.registerCommand('kova.askActiveFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage('Open a file first.');
        return;
      }
      const prompt = await vscode.window.showInputBox({
        prompt: `Ask KOVA about ${path.basename(editor.document.fileName)}`,
        placeHolder: 'e.g. Review this file for bugs and edge cases',
      });
      if (!prompt) return;
      const cwd = getWorkspaceRoot();
      const rel = path.relative(cwd, editor.document.uri.fsPath);
      await chatProvider.handleMessage({ type: 'send', text: `File: ${rel}\n\n${prompt}` });
      await vscode.commands.executeCommand('workbench.view.extension.kova');
    }),
    vscode.commands.registerCommand('kova.reviewSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        vscode.window.showInformationMessage('Select code first.');
        return;
      }
      const cwd = getWorkspaceRoot();
      const rel = path.relative(cwd, editor.document.uri.fsPath);
      const selected = editor.document.getText(editor.selection);
      const prompt = `Review the following code snippet from ${rel} for bugs, edge cases, and improvements:\n\n\`\`\`\n${selected}\n\`\`\``;
      await chatProvider.handleMessage({ type: 'send', text: prompt });
      await vscode.commands.executeCommand('workbench.view.extension.kova');
    }),
    vscode.commands.registerCommand('kova.doctor', async () => {
      const cwd = getWorkspaceRoot();
      await runKova(['doctor', '--cwd', cwd, '--json'], cwd, outputChannel, 'Doctor');
    }),
    { dispose: () => chatProvider.dispose() }
  );
}

function deactivate() {}

module.exports = { activate, deactivate, renderDiffHtml };
