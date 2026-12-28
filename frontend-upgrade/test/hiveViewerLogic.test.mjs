import test from 'node:test';
import assert from 'node:assert/strict';
import { formatHiveBoard, formatHiveMemory, parseHiveAgents } from '../src/hiveViewerLogic.ts';

test('parseHiveAgents keeps valid agents and normalizes labels', () => {
  assert.deepEqual(parseHiveAgents([{ id: 'a1', name: 'Coder', role: 'dev', status: 'busy' }, {}]), [
    { id: 'a1', name: 'Coder', role: 'dev', status: 'busy' },
  ]);
});

test('formatHiveBoard and formatHiveMemory handle empty and object payloads', () => {
  assert.match(formatHiveBoard(''), /empty/);
  assert.match(formatHiveMemory(null), /No shared memory/);
  assert.match(formatHiveBoard({ note: 'hi' }), /"note": "hi"/);
});
