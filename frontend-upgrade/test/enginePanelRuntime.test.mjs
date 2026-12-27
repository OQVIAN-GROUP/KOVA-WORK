import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMcpPoolSummary, parseMcpPoolSessions, parseRuntimeHealth } from '../src/enginePanelLogic.ts';

test('runtime health validates the IPC response', () => {
  const health = { activeRuns: 1, backgroundProcs: 0, warmMcpSessions: 2, openBreakers: ['agent'], platform: 'linux' };
  assert.deepEqual(parseRuntimeHealth(health), health);
  assert.throws(() => parseRuntimeHealth({ ...health, openBreakers: null }));
  assert.throws(() => parseRuntimeHealth({ ...health, activeRuns: -1 }));
});

test('MCP pool summaries exclude malformed entries', () => {
  const session = { serverId: 'server', pid: 123, idleSecs: 4, requestsHandled: 2 };
  assert.deepEqual(parseMcpPoolSessions([null, session]), [session]);
  assert.throws(() => parseMcpPoolSessions(null));
  assert.equal(formatMcpPoolSummary([]), '0 warm sessions');
  assert.equal(formatMcpPoolSummary([session]), '1 warm session');
});
