import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResumePrompt, describeLiveActivity, detectRunTarget, engineSnapshotKey, extractCodeBlocks, extractReleaseUpdate, formatContextMeter, formatConversationMarkdown, formatToolDuration, isNewerSemver, nextPermissionMode, parseDiffLines, resolveRunTarget, resolveSessionLaunch, selectRecoverableEngineSession, summarizeTurnMetrics } from '../src/engineRouting.ts';

test('parseDiffLines classifies diff prefixes and enforces maxLines', () => {
  const sample = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', '+extra'].join('\n');
  const parsed = parseDiffLines(sample, 6);
  assert.equal(parsed.truncatedCount, 1);
  assert.deepEqual(
    parsed.lines.map(l => l.kind),
    ['meta', 'meta', 'meta', 'ctx', 'del', 'add'],
  );
});

test('engineSnapshotKey detects text growth, tool changes, approvals, and done transitions', () => {
  const base = {
    status: 'running',
    done: false,
    text: 'hi',
    toolCalls: [],
    pendingApproval: null,
    usage: { totalTokens: 10 },
    error: null,
  };
  const k1 = engineSnapshotKey(base);
  assert.equal(k1, engineSnapshotKey({ ...base }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, text: 'hello' }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, thinking: 'reading files…' }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, toolCalls: [{ ok: true, running: false }] }));
  assert.notEqual(
    engineSnapshotKey({ ...base, toolCalls: [{ ok: true, running: true, output: 'line1' }] }),
    engineSnapshotKey({ ...base, toolCalls: [{ ok: true, running: true, output: 'line1\nline2' }] }),
  );
  assert.notEqual(k1, engineSnapshotKey({ ...base, pendingApproval: { callId: 'c1' } }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, pendingQuestion: { callId: 'q1' } }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, steeredMessages: ['focus on tests'] }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, retryNotice: 'Provider rate-limited — retrying in 2s (1/5)…' }));
  assert.notEqual(
    engineSnapshotKey({ ...base, retryNotice: 'Provider rate-limited — retrying in 2s (1/5)…' }),
    engineSnapshotKey({ ...base, retryNotice: 'Provider rate-limited — retrying in 4s (2/5)…' }),
  );
  assert.notEqual(
    k1,
    engineSnapshotKey({
      ...base,
      retryState: { message: 'Rate limited', attempt: 1, maxAttempts: 5, nextAtMs: 1000 },
    }),
  );
  assert.notEqual(
    engineSnapshotKey({
      ...base,
      retryState: { message: 'Rate limited', attempt: 1, maxAttempts: 5, nextAtMs: 1000 },
    }),
    engineSnapshotKey({
      ...base,
      retryState: { message: 'Rate limited', attempt: 2, maxAttempts: 5, nextAtMs: 3000 },
    }),
  );
  assert.notEqual(k1, engineSnapshotKey({ ...base, done: true, status: 'completed' }));
  assert.notEqual(
    k1,
    engineSnapshotKey({ ...base, usage: { totalTokens: 10, cacheReadTokens: 5 } }),
  );
  assert.notEqual(
    k1,
    engineSnapshotKey({ ...base, usage: { totalTokens: 10, cacheCreationTokens: 3 } }),
  );
  const beforeCompact = { ...base, contextTokens: 128_000, contextWindowTokens: 128_000 };
  assert.notEqual(engineSnapshotKey(beforeCompact), engineSnapshotKey({ ...beforeCompact, contextCompacting: true }));
  assert.notEqual(engineSnapshotKey(beforeCompact), engineSnapshotKey({ ...beforeCompact, contextTokens: 64_000, contextCompactions: 1 }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, durationMs: 1200 }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, tokensPerSec: 48.2 }));
});

test('buildResumePrompt formats continuation prompt with and without completed tool calls', () => {
  assert.equal(
    buildResumePrompt({ lastPrompt: 'fix tests', toolCallsCompleted: 0 }),
    'Continue the interrupted task from where it stopped. Original request: fix tests',
  );
  assert.equal(
    buildResumePrompt({ lastPrompt: 'refactor auth', toolCallsCompleted: 3 }),
    'Continue the interrupted task from where it stopped (3 tool calls already completed — do not redo finished work). Original request: refactor auth',
  );
});

test('resolveSessionLaunch requires a working directory before starting a session', () => {
  assert.deepEqual(resolveSessionLaunch(''), {
    requiresFolder: true,
    targetRepo: '',
  });
  assert.deepEqual(resolveSessionLaunch('   '), {
    requiresFolder: true,
    targetRepo: '',
  });
  assert.deepEqual(resolveSessionLaunch('/tmp/repo'), {
    requiresFolder: false,
    targetRepo: '/tmp/repo',
  });
});

test('defaults to native Rust Engine for ordinary prompts and cli mentions', () => {
  assert.deepEqual(detectRunTarget('fix the auth bug'), { mode: 'engine' });
  assert.deepEqual(detectRunTarget('refactor the cli argument parser'), { mode: 'engine' });
  assert.deepEqual(detectRunTarget('add tests for cli output'), { mode: 'engine' });
});

test('auto-routes to CLI when explicitly asked and picks named provider', () => {
  assert.deepEqual(detectRunTarget('use cli to run tests'), { mode: 'cli' });
  assert.deepEqual(detectRunTarget('/cli check git status'), { mode: 'cli' });
  assert.deepEqual(detectRunTarget('@cli explain this repo'), { mode: 'cli' });
  assert.deepEqual(detectRunTarget('run this via claude cli'), { mode: 'cli', providerId: 'claude-sub' });
  assert.deepEqual(detectRunTarget('use opencode cli to refactor'), { mode: 'cli', providerId: 'opencode-sub' });
  assert.deepEqual(detectRunTarget('with codex cli fix build'), { mode: 'cli', providerId: 'codex-sub' });
  assert.deepEqual(detectRunTarget('using gemini cli summarize docs'), { mode: 'cli', providerId: 'gemini-sub' });
});

test('selectRecoverableEngineSession only matches exact id and never hijacks a new chat', () => {
  const list = [
    { id: 'old-1', title: 'hi' },
    { id: 'sess-new', title: 'other' },
  ];
  assert.equal(selectRecoverableEngineSession(list, 'sess-new', true), null);
  assert.equal(selectRecoverableEngineSession(list, 'sess-brand-new', false), null);
  assert.deepEqual(selectRecoverableEngineSession(list, 'sess-new', false), { id: 'sess-new', title: 'other' });
});

test('isNewerSemver and extractReleaseUpdate validate version and repo URL', () => {
  assert.equal(isNewerSemver('v0.9.5', '0.9.4'), true);
  assert.equal(isNewerSemver('0.9.4', '0.9.4'), false);
  assert.equal(isNewerSemver('0.9.3', '0.9.4'), false);
  assert.equal(isNewerSemver('bad', '0.9.4'), false);
  assert.deepEqual(
    extractReleaseUpdate(
      { tag_name: 'v0.9.5', html_url: 'https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/tag/v0.9.5' },
      '0.9.4',
    ),
    { version: '0.9.5', url: 'https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/tag/v0.9.5' },
  );
  assert.equal(
    extractReleaseUpdate({ tag_name: 'v0.9.5', html_url: 'https://evil.example/releases/tag/v0.9.5' }, '0.9.4'),
    null,
  );
  assert.equal(
    extractReleaseUpdate({ tag_name: 'v0.9.4', html_url: 'https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/tag/v0.9.4' }, '0.9.4'),
    null,
  );
});

test('nextPermissionMode cycles plan -> ask -> accept_edits -> bypass -> plan', () => {
  assert.equal(nextPermissionMode('plan'), 'ask');
  assert.equal(nextPermissionMode('manual'), 'ask');
  assert.equal(nextPermissionMode('ask'), 'accept_edits');
  assert.equal(nextPermissionMode('accept_edits'), 'bypass');
  assert.equal(nextPermissionMode('bypass'), 'plan');
});

test('formatContextMeter formats compact label and warns at 75%', () => {
  assert.deepEqual(formatContextMeter(14_200, 250_000), { label: '14.2k / 250k · 6%', pct: 6, warn: false });
  assert.deepEqual(formatContextMeter(200_000, 250_000), { label: '200k / 250k · 80%', pct: 80, warn: true });
  assert.deepEqual(formatContextMeter(0, 250_000), { label: '0 / 250k · 0%', pct: 0, warn: false });
});

test('describeLiveActivity shows running tool or Preparing line', () => {
  assert.equal(
    describeLiveActivity([{ name: 'write_file', summary: 'index.html', running: true }], ''),
    'Writing index.html',
  );
  assert.equal(
    describeLiveActivity([], 'thinking...\nPreparing edit_file…\n'),
    'Preparing edit_file…',
  );
  assert.equal(describeLiveActivity([], ''), undefined);
});

test('formatConversationMarkdown exports clean markdown thread', () => {
  const md = formatConversationMarkdown('Demo', [
    { prompt: 'hi', output: 'hello', toolCalls: [{ name: 'read_file', ok: true }] },
  ]);
  assert.ok(md.startsWith('# Demo'));
  assert.ok(md.includes('## User\n\nhi'));
  assert.ok(md.includes('- Tools: read_file'));
  assert.ok(md.includes('## Agent\n\nhello'));
});

test('formatToolDuration and extractCodeBlocks work cleanly', () => {
  assert.equal(formatToolDuration(120), '120ms');
  assert.equal(formatToolDuration(2450), '2.5s');
  assert.equal(formatToolDuration(undefined), '');
  assert.deepEqual(
    extractCodeBlocks('intro\n```rust\nfn main() {}\n```\ntext\n```ts\nconst x = 1;\n```'),
    [
      { lang: 'rust', code: 'fn main() {}' },
      { lang: 'ts', code: 'const x = 1;' },
    ],
  );
});

test('summarizeTurnMetrics counts words, code blocks, and unique edited files', () => {
  const out = 'Here is code:\n```ts\nconst a = 1;\n```\nDone.';
  assert.deepEqual(
    summarizeTurnMetrics(out, [
      { change: { path: 'a.ts' } },
      { change: { path: 'a.ts' } },
      { change: { path: 'b.ts' } },
    ]),
    { words: 10, codeBlocks: 1, editedFiles: 2 },
  );
});

test('routes restored subscription models through the CLI instead of the API engine', () => {
  for (const provider of ['codex-sub', 'claude-sub', 'gemini-sub']) {
    const result = resolveRunTarget('Hi', 'engine', 'claude-sub', provider, 'model-1');
    assert.equal(result.mode, 'cli');
    assert.equal(result.cliProvider, provider);
    assert.equal(result.cliModel, 'model-1');
  }
  assert.equal(resolveRunTarget('Hi', 'engine', 'claude-sub', 'openai-api', 'gpt-5').mode, 'engine');
  assert.equal(resolveRunTarget('use gemini cli', 'engine', 'claude-sub', 'openai-api', 'gpt-5').cliModel, null);
  assert.equal(resolveRunTarget('Hi', 'engine', 'claude-sub', 'opencode-sub', 'opencode/big-pickle').freeChat, true);
});
