import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRegistry, toggleRoutine } from '../src/routineRegistry.ts';

test('toggle preserves registry metadata, steps and other routines without mutating the source', () => {
  const item = { id: 'report', steps: [{ action: 'report' }], enabled: true };
  const data = parseRegistry({ schemaVersion: 1, routines: [item, { name: 'other' }] });
  assert.deepEqual(toggleRoutine(data, 0, item), {
    schemaVersion: 1, routines: [{ ...item, enabled: false }, { name: 'other' }],
  });
  assert.equal(item.enabled, true);
  assert.equal(toggleRoutine(data, 1, data.routines[1]).routines[1].enabled, true);
  assert.throws(() => toggleRoutine(data, 0, { ...item, enabled: false }), /changed/);
  assert.throws(() => toggleRoutine(data, 2, item), /changed/);
});

test('malformed routine entries block writes', () => {
  for (const raw of [null, {}, { routines: [null] }, { routines: [{ enabled: 'false' }] }]) {
    assert.throws(() => parseRegistry(raw), /Invalid/);
  }
});
