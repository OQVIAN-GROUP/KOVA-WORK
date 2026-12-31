import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_SESSION_TITLE_MAX_CHARS,
  SESSION_SEARCH_DEBOUNCE_MS,
  SESSION_SEARCH_MIN_CHARS,
  mergeSessionSearchResults,
  parseSessionSearchResults,
  parseSessionSummary,
  pickExportSessionId,
  sanitizeSessionTitle,
  sessionSummaryToChatItem,
  shouldRunSessionSearch,
  truncateSessionTitle,
} from '../src/sessionIpc.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const summary = (overrides = {}) => ({
  id: 'esess-1',
  workspaceId: 'company',
  title: 'Plan release',
  repoCwd: '',
  providerId: 'openrouter',
  model: 'anthropic/claude-sonnet-4',
  headSeq: 4,
  forkedFromSessionId: null,
  forkedFromSeq: null,
  createdAtMs: 1000,
  updatedAtMs: 2000,
  ...overrides,
});

test('deep search only activates with 2+ non-space characters and uses a short debounce', () => {
  assert.equal(SESSION_SEARCH_MIN_CHARS, 2);
  assert.ok(SESSION_SEARCH_DEBOUNCE_MS >= 250 && SESSION_SEARCH_DEBOUNCE_MS <= 300);
  assert.equal(shouldRunSessionSearch(''), false);
  assert.equal(shouldRunSessionSearch(' a '), false);
  assert.equal(shouldRunSessionSearch('ab'), true);
  assert.equal(shouldRunSessionSearch('  release plan '), true);
});

test('rename title sanitizer strips control characters, collapses whitespace, and enforces the cap', () => {
  assert.equal(sanitizeSessionTitle('  Plan\u0007   v2.4  '), 'Plan v2.4');
  assert.equal(sanitizeSessionTitle('   \n\t  '), '');
  const long = sanitizeSessionTitle('a'.repeat(90));
  assert.equal(long.length, LOCAL_SESSION_TITLE_MAX_CHARS);
  assert.equal(truncateSessionTitle('x'.repeat(90)).length, LOCAL_SESSION_TITLE_MAX_CHARS);
  assert.ok(truncateSessionTitle('x'.repeat(90)).endsWith('…'));
  assert.equal(truncateSessionTitle('  '), 'Untitled session');
});

test('SessionSummary parser validates camelCase Rust JSON and drops malformed rows', () => {
  const valid = parseSessionSummary(summary());
  assert.equal(valid.id, 'esess-1');
  assert.equal(valid.workspaceId, 'company');
  assert.equal(valid.headSeq, 4);

  assert.equal(parseSessionSummary(null), null);
  assert.equal(parseSessionSummary({ ...summary(), id: '' }), null);
  assert.equal(parseSessionSummary({ ...summary(), headSeq: '4' }), null);
  assert.equal(parseSessionSummary({ ...summary(), updatedAtMs: Number.NaN }), null);
  assert.equal(parseSessionSummary({ ...summary(), forkedFromSeq: 'bad' }), null);

  const parsed = parseSessionSearchResults([
    summary({ id: 'a' }),
    summary({ id: 'a', title: 'duplicate' }),
    null,
    summary({ id: 'b', title: 'Second' }),
  ]);
  assert.deepEqual(parsed.map(item => item.id), ['a', 'b']);
  assert.equal(parseSessionSearchResults('not an array').length, 0);
});

test('SQLite summaries become local session items with their engine id linked', () => {
  const item = sessionSummaryToChatItem({
    ...summary(),
    id: 'esess-99',
    title: 'y'.repeat(90),
  });
  assert.equal(item.id, 'esess-99');
  assert.equal(item.engineSessionId, 'esess-99');
  assert.equal(item.createdAt, 1000);
  assert.ok(item.title.length <= LOCAL_SESSION_TITLE_MAX_CHARS);
});

test('deep search merge keeps local rows, opens foreign sessions, and preserves local-only matches', () => {
  const local = [
    { id: 'local-1', title: 'Local one', draft: 'd1', createdAt: 1, engineSessionId: 'eng-1' },
    { id: 'local-2', title: 'Local two', draft: 'd2', createdAt: 2, engineSessionId: 'eng-2' },
    { id: 'local-3', title: 'Local only', draft: 'd3', createdAt: 3 },
  ];
  const engineIds = new Map([['local-1', 'eng-1'], ['local-2', 'eng-2']]);
  const engineIdFor = item => item.engineSessionId ?? engineIds.get(item.id) ?? null;
  const merged = mergeSessionSearchResults(
    local,
    [local[1], local[2]],
    [
      summary({ id: 'eng-1', title: 'Remote title' }),
      summary({ id: 'esess-foreign', title: 'Found in payload' }),
      summary({ id: 'eng-1', title: 'Duplicate' }),
    ],
    engineIdFor,
  );
  assert.deepEqual(merged.map(item => item.id), ['local-1', 'esess-foreign', 'local-2', 'local-3']);
  assert.equal(merged[0].title, 'Local one');
  assert.equal(merged[1].engineSessionId, 'esess-foreign');
  assert.equal(merged[2].title, 'Local two');
  assert.equal(merged[3].title, 'Local only');
});

test('export prefers a live SQLite session id then falls back to the latest turn session id', () => {
  assert.equal(pickExportSessionId('  esess-live ', [{ sessionId: 'old' }]), 'esess-live');
  assert.equal(pickExportSessionId(null, [{ sessionId: 'old' }, { sessionId: 'esess-new' }]), 'esess-new');
  assert.equal(pickExportSessionId('', [{ sessionId: '  ' }, {}]), null);
});

test('sidebar and /export are wired to the typed SQLite session IPCs', () => {
  const main = readFileSync(join(root, 'src/main.tsx'), 'utf8');
  const runtime = readFileSync(join(root, 'src/engineRuntimeIpc.ts'), 'utf8');
  const run = readFileSync(join(root, 'src/KovaWorkRun.tsx'), 'utf8');
  for (const cmd of ['engine_session_rename', 'engine_session_delete', 'engine_session_search', 'engine_session_export_md']) {
    assert.match(runtime, new RegExp(`'${cmd}'`), `missing ${cmd} wrapper`);
  }
  assert.match(runtime, /Promise<SessionSummary>/);
  assert.match(runtime, /Promise<SessionDeleteResult>/);
  assert.match(runtime, /Promise<SessionSummary\[\]>/);
  assert.match(main, /searchSessions\(/);
  assert.match(main, /renameSession\(/);
  assert.match(main, /deleteSession\(/);
  assert.match(main, /window\.confirm/);
  assert.match(main, /sessionSearchReqRef/);
  assert.match(run, /buildStandaloneSessionHtml\(/);
  assert.match(run, /downloadStandaloneHtml\(/);
});
