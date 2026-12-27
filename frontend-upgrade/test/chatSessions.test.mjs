import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_CHAT_SESSIONS,
  filterChatSessions,
  loadChatSessions,
  loadSessionDraft,
  saveSessionDraft,
  prependChatSession,
  refineSessionTitle,
  removeChatSession,
  saveChatSessions,
  sessionTitleFromPrompt,
} from '../src/chatSessions.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)); },
  };
}

test('sessionTitleFromPrompt strips control chars, collapses whitespace, and caps length', () => {
  assert.equal(sessionTitleFromPrompt('\n\u0007  Plan   v2.4   release \n second line'), 'Plan v2.4 release');
  assert.equal(sessionTitleFromPrompt('   \n  '), 'Untitled session');
  const long = sessionTitleFromPrompt('a'.repeat(80));
  assert.equal(long.length, 44);
  assert.ok(long.endsWith('…'));
});

test('prependChatSession deduplicates, caps at MAX_CHAT_SESSIONS, and persists safely', () => {
  const store = memoryStorage();
  let sessions = [];
  for (let i = 0; i < MAX_CHAT_SESSIONS + 4; i++) {
    const res = prependChatSession(sessions, `Prompt ${i}`, 1000 + i);
    assert.ok(res);
    sessions = res.sessions;
  }
  assert.equal(sessions.length, MAX_CHAT_SESSIONS);
  assert.equal(sessions[0].title, `Prompt ${MAX_CHAT_SESSIONS + 3}`);
  const dup = prependChatSession(sessions, `Prompt ${MAX_CHAT_SESSIONS + 3}`, 9999);
  assert.ok(dup);
  assert.equal(dup.sessions.length, MAX_CHAT_SESSIONS);
  assert.equal(dup.sessions[0].createdAt, 9999);

  assert.equal(saveChatSessions('ws-1', dup.sessions, store), true);
  assert.equal(loadChatSessions('ws-1', store).length, MAX_CHAT_SESSIONS);
  assert.equal(loadChatSessions('ws-2', store).length, 0);

  const afterRemove = removeChatSession(dup.sessions, dup.created.id);
  assert.equal(afterRemove.length, MAX_CHAT_SESSIONS - 1);
});

test('loadChatSessions drops malformed entries safely', () => {
  const store = memoryStorage();
  store.setItem('kova-chat-sessions-bad', JSON.stringify([
    { id: 'ok', title: 'Valid', draft: 'hello', createdAt: 123 },
    { id: '', title: 'Bad', draft: 'x', createdAt: 123 },
    { id: 'nan', title: 'Bad', draft: 'x', createdAt: 'nope' },
    null,
  ]));
  const loaded = loadChatSessions('bad', store);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'ok');
});

test('refineSessionTitle upgrades generic greeting titles on first real prompt', () => {
  assert.equal(refineSessionTitle('hi', 'Build a 3D globe in Three.js'), 'Build a 3D globe in Three.js');
  assert.equal(refineSessionTitle('Hello!', 'Fix auth bug'), 'Fix auth bug');
  assert.equal(refineSessionTitle('hi', 'hey'), 'hi');
  assert.equal(refineSessionTitle('Refactor router', 'add tests'), 'Refactor router');
});

test('filterChatSessions filters case-insensitively by title or draft', () => {
  const sessions = [
    { id: '1', title: 'Fix Auth', draft: 'jwt middleware', createdAt: 1 },
    { id: '2', title: '3D Globe', draft: 'three.js shader', createdAt: 2 },
  ];
  assert.equal(filterChatSessions(sessions, '').length, 2);
  assert.deepEqual(filterChatSessions(sessions, 'JWT').map(s => s.id), ['1']);
  assert.deepEqual(filterChatSessions(sessions, 'globe').map(s => s.id), ['2']);
  assert.equal(filterChatSessions(sessions, 'missing').length, 0);
});

test('saveSessionDraft and loadSessionDraft persist bounded drafts', () => {
  const store = memoryStorage();
  assert.equal(saveSessionDraft('s1', 'work in progress', store), true);
  assert.equal(loadSessionDraft('s1', store), 'work in progress');
  assert.equal(loadSessionDraft('unknown', store), '');
  assert.equal(saveSessionDraft('', 'nope', store), false);
});
