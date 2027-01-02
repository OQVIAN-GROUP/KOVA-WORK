import test from 'node:test';
import assert from 'node:assert/strict';
import { canStartTeamTask } from '../src/teamTaskRun.ts';

test('only new or stopped tasks may be started', () => {
  for (const status of [undefined, 'failed', 'cancelled', 'interrupted', 'incomplete', 'limited']) {
    assert.equal(canStartTeamTask(status), true);
  }
  for (const status of ['starting', 'running', 'awaiting_approval', 'cancelling', 'completed', 'unknown']) {
    assert.equal(canStartTeamTask(status), false);
  }
});
