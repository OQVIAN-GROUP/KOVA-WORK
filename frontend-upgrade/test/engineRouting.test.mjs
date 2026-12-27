import assert from 'node:assert/strict';
import test from 'node:test';
import { detectRunTarget, resolveSessionLaunch } from '../src/engineRouting.ts';

test('resolveSessionLaunch separates Chat mode (no folder) from Code mode (folder required)', () => {
  assert.deepEqual(resolveSessionLaunch({ sessionMode: 'chat', repoCwd: '' }), {
    requiresFolder: false,
    targetRepo: '',
    toolAccessOverride: 'chat',
  });
  assert.deepEqual(resolveSessionLaunch({ sessionMode: 'chat', repoCwd: '/tmp/repo' }), {
    requiresFolder: false,
    targetRepo: '',
    toolAccessOverride: 'chat',
  });
  assert.deepEqual(resolveSessionLaunch({ sessionMode: 'code', repoCwd: '   ' }), {
    requiresFolder: true,
    targetRepo: '',
    toolAccessOverride: null,
  });
  assert.deepEqual(resolveSessionLaunch({ sessionMode: 'code', repoCwd: '/tmp/repo' }), {
    requiresFolder: false,
    targetRepo: '/tmp/repo',
    toolAccessOverride: null,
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
