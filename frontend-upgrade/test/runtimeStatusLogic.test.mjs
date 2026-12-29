import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSandboxLabel,
  summarizeRuntimeHealth,
} from '../src/runtimeStatusLogic.ts';

test('formatSandboxLabel reports active, off, unavailable, and checking states', () => {
  assert.equal(formatSandboxLabel(null), 'Checking');
  assert.equal(
    formatSandboxLabel({
      platform: 'linux',
      backend: 'bwrap',
      available: true,
      policyEnabled: true,
      envOverride: false,
    }),
    'bwrap active',
  );
  assert.equal(
    formatSandboxLabel({
      platform: 'darwin',
      backend: 'seatbelt',
      available: true,
      policyEnabled: false,
      envOverride: false,
    }),
    'seatbelt (off)',
  );
  assert.equal(
    formatSandboxLabel({
      platform: 'win32',
      backend: 'none',
      available: false,
      policyEnabled: false,
      envOverride: false,
    }),
    'Unavailable',
  );
});

test('summarizeRuntimeHealth highlights open guards, active runs, and idle state', () => {
  assert.deepEqual(summarizeRuntimeHealth(null), { state: 'off', label: 'Offline' });
  assert.deepEqual(
    summarizeRuntimeHealth({
      activeRuns: 1,
      backgroundProcs: 0,
      warmMcpSessions: 0,
      openBreakers: ['openai-api'],
      platform: 'linux',
    }),
    { state: 'warn', label: '1 guard open' },
  );
  assert.deepEqual(
    summarizeRuntimeHealth({
      activeRuns: 0,
      backgroundProcs: 0,
      warmMcpSessions: 0,
      openBreakers: ['openai-api', 'openrouter-api'],
      platform: 'linux',
    }),
    { state: 'warn', label: '2 guards open' },
  );
  assert.deepEqual(
    summarizeRuntimeHealth({
      activeRuns: 2,
      backgroundProcs: 1,
      warmMcpSessions: 1,
      openBreakers: [],
      platform: 'linux',
    }),
    { state: 'live', label: '2 running' },
  );
  assert.deepEqual(
    summarizeRuntimeHealth({
      activeRuns: 0,
      backgroundProcs: 0,
      warmMcpSessions: 0,
      openBreakers: [],
      platform: 'linux',
    }),
    { state: 'live', label: 'Idle' },
  );
});
