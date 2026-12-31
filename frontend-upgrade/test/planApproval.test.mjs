import test from 'node:test';
import assert from 'node:assert/strict';
import { approvePlan } from '../src/planApproval.ts';

test('approval starts execution with the selected permission immediately', () => {
  const calls = [];
  approvePlan('accept_edits', mode => calls.push(mode), (prompt, options) => calls.push({ prompt, options }));
  assert.equal(calls[0], 'accept_edits');
  assert.match(calls[1].prompt, /Execute the approved plan/);
  assert.equal(calls[1].options.permissionMode, 'accept_edits');
});
