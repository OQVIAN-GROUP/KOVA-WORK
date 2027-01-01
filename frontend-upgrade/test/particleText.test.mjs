import test from 'node:test';
import assert from 'node:assert/strict';
import { particleFade, particleGather } from '../src/components/particleTextMotion.ts';

test('particles gather over 1600ms with a horizontal 420ms stagger', () => {
  assert.deepEqual(particleGather(0, 0, 100), { t: 0, ease: 0 });
  assert.equal(particleGather(420, 100, 100).t, 0);
  assert.equal(particleGather(1600, 0, 100).ease, 1);
  assert.equal(particleGather(2020, 100, 100).ease, 1);
});

test('particles crossfade smoothly into the watermark', () => {
  assert.equal(particleFade(0), 0);
  assert.equal(particleFade(1300), 0);
  assert.equal(particleFade(1660), 0.5);
  assert.equal(particleFade(2020), 1);
  assert.equal(particleFade(3000), 1);
});
