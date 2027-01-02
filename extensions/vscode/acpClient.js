'use strict';

/**
 * Zero-dependency JSON-RPC 2.0 client for `kova acp` over stdio.
 * Pure Node.js (no `vscode` import) so it can be unit-tested directly.
 */
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

class AcpClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.command = options.command || 'kova';
    this.args = Array.isArray(options.args) ? options.args : ['acp'];
    this.cwd = options.cwd || process.cwd();
    this.env = options.env || process.env;
    this.spawnFn = options.spawnFn || spawn;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.closed = false;
  }

  start() {
    if (this.proc) return this;
    this.closed = false;
    this.proc = this.spawnFn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.on('data', (chunk) => this._handleStdout(chunk));
    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > 64 * 1024) {
        this.stderrBuffer = this.stderrBuffer.slice(-32 * 1024);
      }
      this.emit('stderr', text);
    });
    this.proc.on('error', (err) => this._failAll(err));
    this.proc.on('exit', (code, signal) => {
      this.closed = true;
      this.emit('exit', { code, signal });
      this._failAll(new Error(`kova acp exited (code=${code}, signal=${signal || 'none'})`));
    });
    return this;
  }

  _handleStdout(chunk) {
    this.stdoutBuffer += chunk.toString();
    if (this.stdoutBuffer.length > 16 * 1024 * 1024) {
      this.stdoutBuffer = this.stdoutBuffer.slice(-1024 * 1024);
    }
    let idx;
    while ((idx = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line.trim()) continue;
      this._handleLine(line);
    }
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.emit('malformed', line);
      return;
    }
    if (msg && msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'ACP request failed');
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }
    if (msg && msg.method) {
      if (msg.id !== undefined && msg.id !== null) {
        // Server-initiated request: reply unsupported so the server never hangs.
        try {
          this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by VS Code extension' } });
        } catch {}
      }
      if (msg.method === 'session/update') {
        this.emit('update', msg.params || {});
      } else {
        this.emit('notification', msg);
      }
      return;
    }
    this.emit('message', msg);
  }

  _write(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('kova acp is not running');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _failAll(err) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  request(method, params = {}, timeoutMs = 0) {
    if (!this.proc) this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request timed out: ${method}`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  initialize(params = {}) {
    return this.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'kova-vscode', version: '0.10.4' },
      ...params,
    });
  }

  newSession(options = {}) {
    return this.request('session/new', {
      cwd: options.cwd || this.cwd,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    });
  }

  prompt(sessionId, prompt, extra = {}) {
    return this.request('session/prompt', { sessionId, prompt, ...extra });
  }

  cancel(sessionId) {
    return this.request('session/cancel', { sessionId });
  }

  steer(sessionId, message) {
    return this.request('session/steer', { sessionId, message });
  }

  approve(sessionId, callId, decision) {
    return this.request('session/approve', { sessionId, callId, decision });
  }

  close() {
    if (!this.proc) return;
    this.closed = true;
    try {
      this.proc.stdin.end();
    } catch {}
    try {
      this.proc.kill();
    } catch {}
    this.proc = null;
    this._failAll(new Error('kova acp client closed'));
  }
}

/** Split a unified diff into typed lines for rendering in the chat/diff preview. */
function classifyDiffLines(diff) {
  if (typeof diff !== 'string') return [];
  return diff.split(/\r?\n/).map((line, index) => {
    let kind = 'context';
    if (line.startsWith('+++') || line.startsWith('---')) kind = 'meta';
    else if (line.startsWith('@@')) kind = 'hunk';
    else if (line.startsWith('+')) kind = 'add';
    else if (line.startsWith('-')) kind = 'remove';
    return { index, kind, text: line };
  });
}

function diffSummary(diff) {
  const lines = classifyDiffLines(diff);
  return {
    added: lines.filter((l) => l.kind === 'add').length,
    removed: lines.filter((l) => l.kind === 'remove').length,
    lines,
  };
}

module.exports = { AcpClient, classifyDiffLines, diffSummary };
