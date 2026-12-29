import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_TURN_GAP,
  DEFAULT_TURN_HEIGHT,
  THREAD_VIRTUAL_OVERSCAN,
  THREAD_VIRTUALIZE_THRESHOLD,
  cacheTurnData,
  computeVirtualWindow,
  estimateTurnHeight,
} from '../src/threadVirtualization.ts';
import viteConfig from '../vite.config.js';

test('derived turn data is reused until the turn is replaced', () => {
  let calls = 0;
  const derive = cacheTurnData(turn => { calls += 1; return turn.output.length; });
  const turn = { output: 'hello' };
  assert.equal(derive(turn), 5);
  assert.equal(derive(turn), 5);
  assert.equal(derive({ ...turn, output: 'hello world' }), 11);
  assert.equal(calls, 2);
});

test('computeVirtualWindow handles an empty thread', () => {
  assert.deepEqual(computeVirtualWindow({ heights: [], scrollTop: 0, viewportHeight: 500 }), {
    start: 0,
    end: 0,
    topSpacer: 0,
    bottomSpacer: 0,
    totalHeight: 0,
    startOffset: 0,
    endOffset: 0,
  });
});

test('computeVirtualWindow renders the full short thread without spacers', () => {
  const heights = [100, 120, 80];
  const window = computeVirtualWindow({ heights, scrollTop: 0, viewportHeight: 2000 });
  assert.equal(window.start, 0);
  assert.equal(window.end, 3);
  assert.equal(window.topSpacer, 0);
  assert.equal(window.bottomSpacer, 0);
  assert.equal(window.totalHeight, 100 + 120 + 80 + DEFAULT_TURN_GAP * 2);
  assert.equal(window.startOffset, 0);
  assert.equal(window.endOffset, 348);
});

test('computeVirtualWindow windows a long thread and preserves total height with spacers', () => {
  const heights = Array.from({ length: 120 }, (_, index) => 100 + (index % 5) * 20);
  const gap = 24;
  const window = computeVirtualWindow({ heights, scrollTop: 4000, viewportHeight: 600, gap });
  assert.ok(window.start > 0, 'expected leading turns to be windowed out');
  assert.ok(window.end < heights.length, 'expected trailing turns to be windowed out');
  assert.ok(window.end - window.start < heights.length, 'expected only a slice to render');

  const offset = (index) => heights.slice(0, index).reduce((sum, height) => sum + height + gap, 0);
  assert.equal(window.topSpacer, Math.max(0, offset(window.start) - gap));
  assert.ok(window.start <= 4000 / gap);
  assert.ok(window.topSpacer + window.endOffset > 4000);

  const fullHeight = heights.reduce((sum, height) => sum + height, 0) + gap * (heights.length - 1);
  assert.equal(window.totalHeight, fullHeight);
  assert.ok(window.topSpacer > 0 && window.bottomSpacer > 0);
  // Spacers replace the removed turns while the flex gap adds one boundary gap per spacer.
  assert.equal(
    window.topSpacer + (window.endOffset - window.startOffset) + window.bottomSpacer + gap * 2,
    fullHeight,
  );
});

test('computeVirtualWindow includes overscan on both sides of the viewport', () => {
  const heights = Array.from({ length: 60 }, () => 100);
  const window = computeVirtualWindow({ heights, scrollTop: 2500, viewportHeight: 500, gap: 20 });
  // With 120px per row, the viewport shows turns 21..24; overscan extends both sides.
  assert.equal(window.start, 21 - THREAD_VIRTUAL_OVERSCAN);
  assert.equal(window.end, 25 + THREAD_VIRTUAL_OVERSCAN);
});

test('computeVirtualWindow clamps scroll and falls back for invalid measurements', () => {
  const heights = [Number.NaN, -10, 0, 150];
  const window = computeVirtualWindow({ heights, scrollTop: -500, viewportHeight: 1000 });
  assert.equal(window.start, 0);
  assert.equal(window.end, 4);
  assert.equal(window.totalHeight, DEFAULT_TURN_HEIGHT * 3 + 150 + DEFAULT_TURN_GAP * 3);

  const bottom = computeVirtualWindow({ heights: Array.from({ length: 10 }, () => 200), scrollTop: 1e9, viewportHeight: 100 });
  assert.equal(bottom.end, 10);
  assert.ok(bottom.start > 0);
  assert.equal(bottom.bottomSpacer, 0);
});

test('estimateTurnHeight scales with content and stays bounded', () => {
  const small = estimateTurnHeight({ prompt: 'hi' });
  const longOutput = estimateTurnHeight({ prompt: 'hi', output: 'line\n'.repeat(200) });
  const big = estimateTurnHeight({
    prompt: 'p'.repeat(5000),
    output: 'o'.repeat(500_000),
    thinking: 't'.repeat(5000),
    plan: 'x'.repeat(5000),
    toolCalls: Array.from({ length: 60 }, () => ({ running: true })),
    status: 'running',
    steeredMessages: ['a', 'b'],
    fallbackFrom: 'engine',
  });
  assert.ok(small >= 120);
  assert.ok(longOutput > small);
  assert.ok(big > longOutput);
  assert.ok(big <= 6000);
  assert.equal(THREAD_VIRTUALIZE_THRESHOLD, 50);
});

test('KovaWorkRun virtualizes long threads with measured, anchored turns', () => {
  const source = readFileSync(new URL('../src/KovaWorkRun.tsx', import.meta.url), 'utf8');
  assert.match(source, /import \{ DEFAULT_TURN_GAP, THREAD_VIRTUAL_OVERSCAN, THREAD_VIRTUALIZE_THRESHOLD, computeVirtualWindow, estimateTurnHeight \} from '\.\/threadVirtualization';/);
  assert.match(source, /const virtualizingThread = turns\.length >= THREAD_VIRTUALIZE_THRESHOLD;/);
  assert.match(source, /const visibleTurns = virtualWindow \? turns\.slice\(virtualWindow\.start, virtualWindow\.end\) : turns;/);
  assert.match(source, /data-virtualized=\{virtualizingThread \? 'true' : undefined\}/);
  assert.match(source, /className="kova-turns-spacer"/);
  assert.match(source, /<div key=\{turn\.id\} className="kova-turn" data-turn-id=\{turn\.id\}>/);
  assert.match(source, /new ResizeObserver\(scheduleMeasure\)/);
  assert.match(source, /const anchor = dist <= 2 \? null : captureScrollAnchor\(el, turnsRef\.current\);/);
  assert.match(source, /setCurrentPrompt\(anchor\?\.id \?\? null\);/);
  assert.match(source, /scrollAnchorRef\.current = near \? null : anchor;/);

  const css = readFileSync(new URL('../src/kova-prompt.css', import.meta.url), 'utf8');
  assert.match(css, /\.kova-turns-spacer \{/);
  assert.match(css, /\.kova-turns\[data-virtualized='true'\] \.kova-turn \{/);
});

test('vite splits react, motion and hugeicons into dedicated vendor chunks', () => {
  const manualChunks = viteConfig.build.rollupOptions.output.manualChunks;
  assert.equal(typeof manualChunks, 'function');
  assert.equal(manualChunks('/repo/node_modules/react/index.js'), 'react-vendor');
  assert.equal(manualChunks('C:\\repo\\node_modules\\react-dom\\client.js'), 'react-vendor');
  assert.equal(manualChunks('/repo/node_modules/scheduler/cjs/scheduler.production.min.js'), 'react-vendor');
  assert.equal(manualChunks('/repo/node_modules/motion/dist/es/index.mjs'), 'motion-vendor');
  assert.equal(manualChunks('/repo/node_modules/motion-dom/dist/index.mjs'), 'motion-vendor');
  assert.equal(manualChunks('/repo/node_modules/motion-utils/dist/index.mjs'), 'motion-vendor');
  assert.equal(manualChunks('/repo/node_modules/framer-motion/dist/es/index.mjs'), 'motion-vendor');
  assert.equal(manualChunks('/repo/node_modules/@hugeicons/core-free-icons/dist/index.js'), 'icons-vendor');
  assert.equal(manualChunks('/repo/node_modules/@hugeicons/react/dist/index.js'), 'icons-vendor');
  assert.equal(manualChunks('/repo/src/main.tsx'), undefined);
  assert.equal(manualChunks('/repo/node_modules/lucide-react/dist/index.js'), undefined);
});
