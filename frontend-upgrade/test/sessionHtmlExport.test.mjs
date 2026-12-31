import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStandaloneSessionHtml, scrubHtmlExportSecrets } from '../src/sessionHtmlExport.ts';

test('scrubHtmlExportSecrets redacts common API keys and bearer tokens', () => {
  const raw = 'key=sk-1234567890abcdef gh=ghp_1234567890abcdef auth=Bearer abcdefghijklmnop';
  const scrubbed = scrubHtmlExportSecrets(raw);
  assert.ok(!scrubbed.includes('sk-1234567890abcdef'));
  assert.ok(!scrubbed.includes('ghp_1234567890abcdef'));
  assert.ok(!scrubbed.includes('abcdefghijklmnop'));
  assert.ok(scrubbed.includes('[REDACTED]'));
});

test('buildStandaloneSessionHtml produces self-contained escaped HTML with diffs and drawers', () => {
  const html = buildStandaloneSessionHtml('<script>alert(1)</script> Session', [
    {
      prompt: 'Fix bug using sk-1234567890abcdef',
      thinking: 'Check lines carefully',
      toolCalls: [
        {
          name: 'edit_file',
          summary: 'src/a.ts',
          ok: true,
          output: 'Replaced 1 occurrence',
          change: { path: 'src/a.ts', added: 1, removed: 1, diff: '@@ -1,1 +1,1 @@\n-old\n+new' },
        },
      ],
      text: 'Done <b>now</b>',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 },
    },
  ]);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('<style>'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('sk-1234567890abcdef'));
  assert.ok(html.includes('class="diff-line diff-add"'));
  assert.ok(html.includes('class="diff-line diff-del"'));
  assert.ok(html.includes('<details class="drawer'));
  assert.ok(html.includes('100 input'));
});

test('code highlighting escapes markup and scrubs tool labels', () => {
  const html = buildStandaloneSessionHtml('test', [{
    prompt: 'hello', text: '\u0060\u0060\u0060js\nconst x = "<script>";\n\u0060\u0060\u0060',
    toolCalls: [{ name: 'sk-12345678901234567890' }]
  }]);
  assert.match(html, /syntax-keyword/);
  assert.doesNotMatch(html, /<script>|sk-12345678901234567890/);
});
