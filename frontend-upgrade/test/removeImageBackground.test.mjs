import test from 'node:test';
import assert from 'node:assert/strict';
import { removeImageBackground } from '../src/removeImageBackground.ts';

function image(rows) {
  const pixels = rows.flatMap(row => [...row].flatMap(c => c === '.' ? [240, 240, 240, 255] : [20, 30, 40, 255]));
  return { width: rows[0].length, height: rows.length, data: new Uint8ClampedArray(pixels) };
}

test('removes only connected background and preserves enclosed subject pixels', () => {
  const input = image(['.....', '.###.', '.#.#.', '.###.', '.....']);
  removeImageBackground(input);
  const alpha = [...input.data].filter((_, i) => i % 4 === 3);
  assert.deepEqual(alpha, [0,0,0,0,0, 0,255,255,255,0, 0,255,255,255,0, 0,255,255,255,0, 0,0,0,0,0]);
});

test('rejects unsupported backgrounds without modifying the image', () => {
  for (const rows of [['...', '...', '...'], ['#..', '###', '...']]) {
    const input = image(rows);
    const original = input.data.slice();
    assert.throws(() => removeImageBackground(input), /flat, contrasting background/);
    assert.deepEqual(input.data, original);
  }
});
