import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeHooksConfig, validateHooksJson } from '../src/hooksEditorLogic.ts';

test('validateHooksJson accepts valid lifecycle hooks and rejects invalid JSON/events', () => {
  const valid = validateHooksJson(serializeHooksConfig([{ event: 'PreToolUse', command: 'echo hi' }]));
  assert.equal(valid.ok, true);
  assert.equal(valid.hooks.length, 1);
  assert.equal(valid.hooks[0].event, 'PreToolUse');

  assert.equal(validateHooksJson('{bad').ok, false);
  assert.equal(validateHooksJson('{"hooks":[{"event":"BadEvent","command":"echo"}]}').ok, false);
  assert.equal(validateHooksJson('{"hooks":[{"event":"Stop","command":"  "}]}').ok, false);
});
