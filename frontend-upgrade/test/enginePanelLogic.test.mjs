import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSessionStats, formatSessionChainBadge, parseMemoryEntries, parseRepoOverview, repoOverviewChips } from '../src/enginePanelLogic.ts';

test('session stats reject malformed responses and distinguish chain integrity', () => {
  const stats = { sessionId: 's', title: 'Thread', totalEvents: 4, userTurns: 1, assistantTurns: 1, toolCalls: 1, failedToolCalls: 0, chainValid: true };
  assert.deepEqual(parseSessionStats(stats), stats);
  assert.equal(formatSessionChainBadge(stats).label, 'Chain valid');
  assert.equal(formatSessionChainBadge({ ...stats, chainValid: false }).label, 'Chain broken');
  assert.throws(() => parseSessionStats({ ...stats, totalEvents: -1 }));
});

test('repository chips and memory lists tolerate malformed entries', () => {
  const overview = parseRepoOverview({ stack: 'React', instructionFiles: ['AGENTS.md'], topLevelEntries: [], npmScripts: ['test'] });
  assert.deepEqual(repoOverviewChips(overview).map(c => c.label), ['Stack: React', 'AGENTS.md', 'npm run test']);
  assert.throws(() => parseRepoOverview(null));
  assert.deepEqual(parseMemoryEntries([null, { id: 'incomplete' }]), []);
});
