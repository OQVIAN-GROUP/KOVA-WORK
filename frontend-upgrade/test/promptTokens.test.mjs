import test from 'node:test';
import assert from 'node:assert/strict';
import { expandAtMentions, expandSlashPrompt, parsePromptToken, splitSlashCommand, stripContextHints } from '../src/promptTokens.ts';

test('parsePromptToken supports slash, @, colon IDs, and mid-string caret', () => {
  assert.deepEqual(parsePromptToken('/br'), { kind: 'slash', query: 'br', start: 0, end: 3 });
  assert.deepEqual(parsePromptToken('check @mcp:git'), { kind: 'at', query: 'mcp:git', start: 6, end: 14 });
  assert.deepEqual(parsePromptToken('ask @web please', 8), { kind: 'at', query: 'web', start: 4, end: 8 });
  assert.equal(parsePromptToken('https://example.com/path'), null);
  assert.equal(parsePromptToken('email@domain.com'), null);
});

test('splitSlashCommand parses standalone commands and trailing arguments', () => {
  assert.deepEqual(splitSlashCommand('/browser'), { cmd: '/browser', rest: '' });
  assert.deepEqual(splitSlashCommand('  /Settings  '), { cmd: '/settings', rest: '' });
  assert.deepEqual(splitSlashCommand('/browser check https://example.com'), {
    cmd: '/browser',
    rest: 'check https://example.com',
  });
  assert.equal(splitSlashCommand('hello /browser'), null);
});

test('expandAtMentions adds concise routing hints for @ mentions without mutating plain text', () => {
  assert.equal(expandAtMentions('hello world'), 'hello world');
  const git = expandAtMentions('@git what changed?');
  assert.match(git, /Workspace context hints/);
  assert.match(git, /git status/);
  const mcp = expandAtMentions('@mcp:github list open PRs');
  assert.match(mcp, /enabled MCP server 'github'/);
  const browser = expandAtMentions('@browser read this tab');
  assert.match(browser, /browser_tabs/);
  assert.equal(expandAtMentions(browser), browser);
  assert.equal(stripContextHints(`${browser}\n\n[Workspace context hints: dup]`), '@browser read this tab');
});

test('stripContextHints stays anchored to trailing hint blocks and preserves mid-text logs', () => {
  const logPrompt = 'Check this log:\n[Workspace context hints: user-pasted literal]\nAssertionError: boom';
  assert.equal(stripContextHints(logPrompt), logPrompt);
  assert.equal(expandAtMentions(logPrompt), logPrompt);

  const withTrailing = `${logPrompt}\n\n[Workspace context hints: real hint]`;
  assert.equal(stripContextHints(withTrailing), logPrompt);
});

test('expandAtMentions replaces trailing hint block when new @ mentions are added or removed', () => {
  const first = expandAtMentions('@git summarize changes');
  assert.match(first, /git status/);
  assert.doesNotMatch(first, /browser_tabs/);

  const updated = expandAtMentions(`${first.replace('@git', '@git @browser')}`);
  assert.match(updated, /browser_tabs/);
  assert.match(updated, /git status/);
  assert.equal((updated.match(/\[Workspace context hints:/g) ?? []).length, 1);

  const strippedMentions = expandAtMentions('plain prompt\n\n[Workspace context hints: stale hint]');
  assert.equal(strippedMentions, 'plain prompt');
});

test('parsePromptToken supports @path/to/file.ext mentions and rejects URLs/emails', () => {
  assert.deepEqual(parsePromptToken('check @src/App.tsx'), {
    kind: 'at',
    query: 'src/app.tsx',
    start: 6,
    end: 18,
  });
  assert.equal(parsePromptToken('https://example.com/path'), null);
  assert.equal(parsePromptToken('email@domain.com'), null);
});

test('expandAtMentions covers Claude Code and ChatGPT/Codex mentions and file paths', () => {
  const res = expandAtMentions('check @diff @branch @errors @tests @memory @canvas @search @symbol @url @src/App.tsx');
  assert.match(res, /git diff/);
  assert.match(res, /ahead\/behind/);
  assert.match(res, /diagnostics/);
  assert.match(res, /unit\/integration tests/);
  assert.match(res, /workspace memory/);
  assert.match(res, /Canvas/);
  assert.match(res, /web_search/);
  assert.match(res, /symbol definition/);
  assert.match(res, /web_fetch/);
  assert.match(res, /Read the referenced file 'src\/App\.tsx'/);
});

test('expandSlashPrompt expands Claude Code and ChatGPT/Codex prompt commands', () => {
  assert.match(expandSlashPrompt('/init', '') ?? '', /AGENTS\.md/);
  assert.match(expandSlashPrompt('/commit', '') ?? '', /git commit/);
  assert.match(expandSlashPrompt('/pr', 'add auth') ?? '', /add auth/);
  assert.match(expandSlashPrompt('/fix', 'login crash') ?? '', /login crash/);
  assert.match(expandSlashPrompt('/security-review', '') ?? '', /security review/);
  assert.match(expandSlashPrompt('/web', 'latest rust') ?? '', /latest rust/);
  assert.match(expandSlashPrompt('/think', '') ?? '', /step by step/);
  assert.match(expandSlashPrompt('/research', '') ?? '', /sources/);
  assert.match(expandSlashPrompt('/summarize', '') ?? '', /bulleted summary/);
  assert.equal(expandSlashPrompt('/nonexistent', 'x'), null);
});

test('parsePromptToken triggers slash menu only at start of draft (F1)', () => {
  assert.equal(parsePromptToken('please run /b'), null);
  assert.equal(parsePromptToken('check /browser'), null);
  assert.deepEqual(parsePromptToken('  /br'), { kind: 'slash', query: 'br', start: 2, end: 5 });
});

test('expandAtMentions strips trailing sentence punctuation (F6) and covers Makefile + workspace sources (F7)', () => {
  const punctuated = expandAtMentions('Check @src/App.tsx.');
  assert.match(punctuated, /Read the referenced file 'src\/App\.tsx' before answering\./);
  assert.doesNotMatch(punctuated, /'src\/App\.tsx\.'/);

  const missingSources = expandAtMentions('Check @Makefile @aiteam @meetings @metrics @files');
  assert.match(missingSources, /Read the referenced file 'Makefile' before answering\./);
  assert.match(missingSources, /AI Team/);
  assert.match(missingSources, /meeting notes/);
  assert.match(missingSources, /metrics/);
  assert.match(missingSources, /workspace files/);
});
