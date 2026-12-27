import assert from 'node:assert/strict';
import test from 'node:test';
import { subagentPrompts } from '../src/agentCodeToolsLogic.ts';

test('subagent prompts ignore blank lines and preserve separate tasks', () => {
  assert.deepEqual(subagentPrompts('  first\r\n\n second  '), ['first', 'second']);
  assert.deepEqual(subagentPrompts(' \n '), []);
  assert.equal(subagentPrompts('a\nb\nc\nd\ne').length, 5);
});
