import test from 'node:test';
import assert from 'node:assert/strict';
import { particleGather, particleRepel } from '../src/components/particleTextMotion.ts';

test('particles gather over 1600ms with a horizontal 420ms stagger', () => {
  assert.deepEqual(particleGather(0, 0, 100), { t: 0, ease: 0 });
  assert.equal(particleGather(420, 100, 100).t, 0);
  assert.equal(particleGather(1600, 0, 100).ease, 1);
  assert.equal(particleGather(2020, 100, 100).ease, 1);
});

test('pointer repulsion is bounded and handles coincident points', () => {
  assert.deepEqual(particleRepel(0, 0, { x: 0, y: 0 }), { x: 0, y: 0 });
  assert.deepEqual(particleRepel(120, 0, { x: 0, y: 0 }), { x: 120, y: 0 });
  assert.deepEqual(particleRepel(60, 0, { x: 0, y: 0 }), { x: 81, y: 0 });
});
