import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildRunFooterMetrics,
  formatCachedTokens,
  formatTokenCount,
  formatTokensPerSecond,
  resolveTokensPerSecond,
} from '../src/runMetrics.ts';

test('formatTokenCount and cache labels keep footer values compact', () => {
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(999), '999');
  assert.equal(formatTokenCount(1000), '1k');
  assert.equal(formatTokenCount(2100), '2.1k');
  assert.equal(formatTokenCount(100_000), '100k');
  assert.equal(formatTokenCount(2_100_000), '2100k');
  assert.equal(formatTokenCount(-5), '0');
  assert.equal(formatCachedTokens(2100), '2.1k cached');
  assert.equal(formatCachedTokens(0), null);
  assert.equal(formatCachedTokens(-1), null);
});

test('formatTokensPerSecond formats explicit and derived rates in tok/s', () => {
  assert.equal(formatTokensPerSecond(48.24), '48.2 tok/s');
  assert.equal(formatTokensPerSecond(50), '50.0 tok/s');
  assert.equal(formatTokensPerSecond(120.4), '120 tok/s');
  assert.equal(formatTokensPerSecond(0), null);
  assert.equal(formatTokensPerSecond(null), null);

  assert.equal(resolveTokensPerSecond({
    usage: { outputTokens: 482, totalTokens: 1200 },
    durationMs: 10_000,
  }), 48.2);
  assert.equal(resolveTokensPerSecond({
    usage: { outputTokens: 0, totalTokens: 500 },
    durationMs: 5_000,
  }), 100);
  assert.equal(resolveTokensPerSecond({
    usage: { outputTokens: 482, totalTokens: 1200 },
    durationMs: 10_000,
    tokensPerSec: 61.5,
  }), 61.5);
  assert.equal(resolveTokensPerSecond({
    usage: { outputTokens: 482, totalTokens: 1200 },
    durationMs: 49,
  }), null);
  assert.equal(resolveTokensPerSecond({ usage: { outputTokens: 482 }, durationMs: 0 }), null);
});

test('buildRunFooterMetrics renders the issue example badge with cache + duration tooltip', () => {
  const metrics = buildRunFooterMetrics({
    status: 'done',
    usage: {
      inputTokens: 900,
      outputTokens: 482,
      totalTokens: 1382,
      cacheReadTokens: 2100,
      cacheCreationTokens: 320,
    },
    durationMs: 10_000,
    maxTokensBudget: 250_000,
  });

  assert.equal(metrics.tokensPerSecond, 48.2);
  assert.equal(metrics.tpsLabel, '48.2 tok/s');
  assert.equal(metrics.cachedLabel, '2.1k cached');
  assert.equal(metrics.badgeText, '48.2 tok/s · 2.1k cached');
  assert.match(metrics.tooltip, /482 out · 1\.4k \/ 250k tok/);
  assert.match(metrics.tooltip, /Prompt cache: 2\.1k read · 320 written/);
  assert.match(metrics.tooltip, /10\.0s/);
  assert.equal(metrics.ariaLabel, '48.2 tokens per second, 2.1k prompt tokens cached');
});

test('buildRunFooterMetrics hides the badge while running and handles partial telemetry', () => {
  const base = {
    status: 'done',
    usage: { outputTokens: 400, totalTokens: 1000, cacheReadTokens: 500 },
    durationMs: 8000,
  };

  assert.equal(buildRunFooterMetrics({ ...base, status: 'running' }).badgeText, null);
  assert.equal(buildRunFooterMetrics({ ...base, status: 'running' }).tpsLabel, null);

  const tpsOnly = buildRunFooterMetrics({ ...base, usage: { outputTokens: 400, totalTokens: 1000 } });
  assert.equal(tpsOnly.badgeText, '50.0 tok/s');

  const cacheOnly = buildRunFooterMetrics({
    ...base,
    status: 'limited',
    usage: { outputTokens: 0, totalTokens: 0, cacheReadTokens: 950 },
    durationMs: 0,
  });
  assert.equal(cacheOnly.badgeText, '950 cached');
  assert.equal(cacheOnly.tpsLabel, null);

  const empty = buildRunFooterMetrics({ status: 'done', usage: null, durationMs: null });
  assert.equal(empty.badgeText, null);
  assert.equal(empty.tooltip, '');

  const explicit = buildRunFooterMetrics({
    ...base,
    tokensPerSec: 72.25,
  });
  assert.equal(explicit.badgeText, '72.3 tok/s · 500 cached');

  const fallback = buildRunFooterMetrics({
    ...base,
    fallbackFrom: '  openrouter  ',
    usage: null,
  });
  assert.equal(fallback.fallbackFrom, 'openrouter');
});

test('KovaWorkRun wires the shared metrics helper and sessionTurns persists cache telemetry', () => {
  const run = readFileSync(new URL('../src/KovaWorkRun.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/kova-prompt.css', import.meta.url), 'utf8');
  const turns = readFileSync(new URL('../src/sessionTurns.ts', import.meta.url), 'utf8');
  const routing = readFileSync(new URL('../src/engineRouting.ts', import.meta.url), 'utf8');

  assert.match(run, /import \{ buildRunFooterMetrics, type RunFooterMetrics \} from '\.\/runMetrics';/);
  assert.match(run, /function RunFooterBadge/);
  assert.match(run, /const metrics = buildRunFooterMetrics\(\{/);
  assert.match(run, /tokensPerSec: turn\.tokensPerSec/);
  assert.match(run, /res\.durationMs/);
  assert.match(run, /res\.tokensPerSec/);
  assert.match(run, /className="kova-run-tps kova-run-metrics"/);
  assert.match(run, /metrics\.tpsLabel/);
  assert.match(run, /metrics\.cachedLabel/);

  assert.match(css, /\.kova-run-metrics\s*\{/);
  assert.match(css, /\.kova-run-metric--cached\s*\{/);
  assert.match(css, /border-radius: 999px;/);

  assert.match(turns, /cacheReadTokens\?: number;/);
  assert.match(turns, /cacheCreationTokens\?: number;/);
  assert.match(turns, /tokensPerSec\?: number;/);
  assert.match(turns, /function sanitizeUsage/);
  assert.match(turns, /tokensPerSec: sanitizeTokensPerSec/);

  assert.match(routing, /res\.usage\?\.cacheReadTokens \?\? 0/);
  assert.match(routing, /res\.usage\?\.cacheCreationTokens \?\? 0/);
  assert.match(routing, /res\.tokensPerSec \?\? 0/);
});
