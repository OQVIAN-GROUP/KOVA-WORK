import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResumePrompt, detectRunTarget, engineSnapshotKey, resolveSessionLaunch } from '../src/engineRouting.ts';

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
  assert.notEqual(k1, engineSnapshotKey({ ...base, toolCalls: [{ ok: true, running: false }] }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, pendingApproval: { callId: 'c1' } }));
  assert.notEqual(k1, engineSnapshotKey({ ...base, done: true, status: 'completed' }));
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
