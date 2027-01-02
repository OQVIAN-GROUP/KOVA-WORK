import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AcpClient, classifyDiffLines, diffSummary } = require('../acpClient.js');

class FakeProc extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
  }
  kill() { this.killed = true; }
}

test('ACP client frames requests, resolves responses and emits session updates', async () => {
  const proc = new FakeProc();
  const client = new AcpClient({
    command: 'kova',
    args: ['acp'],
    spawnFn: () => proc,
  });
  const written = [];
  proc.stdin.on('data', (chunk) => {
    const line = chunk.toString().trim();
    if (!line) return;
    const msg = JSON.parse(line);
    written.push(msg);
    if (msg.method === 'initialize') {
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
    } else if (msg.method === 'session/new') {
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } })}\n`);
    } else if (msg.method === 'session/prompt') {
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } })}\n`);
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
    } else if (msg.id) {
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`);
    }
  });
  client.start();
  await client.initialize({});
  const session = await client.newSession({ cwd: '/tmp/repo', provider: 'openai-api', permissionMode: 'plan' });
  assert.equal(session.sessionId, 'sess-1');
  const updates = [];
  client.on('update', (u) => updates.push(u));
  const result = await client.prompt('sess-1', 'hello');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.sessionUpdate, 'agent_message_chunk');
  await client.approve('sess-1', 'call-1', 'allow_once');
  await client.steer('sess-1', 'focus tests');
  await client.cancel('sess-1');
  assert.deepEqual(written.map((w) => w.method), [
    'initialize', 'session/new', 'session/prompt', 'session/approve', 'session/steer', 'session/cancel',
  ]);
  assert.equal(written[2].params.prompt, 'hello');
  assert.equal(written[3].params.decision, 'allow_once');
  assert.equal(written[4].params.message, 'focus tests');
  client.close();
  assert.equal(proc.killed, true);
});

test('diff helpers classify added, removed, hunk and meta lines', () => {
  const diff = ['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-old', '+new', ' same'].join('\n');
  const lines = classifyDiffLines(diff);
  assert.deepEqual(lines.map((l) => l.kind), ['meta', 'meta', 'hunk', 'remove', 'add', 'context']);
  assert.deepEqual({ added: diffSummary(diff).added, removed: diffSummary(diff).removed }, { added: 1, removed: 1 });
});
