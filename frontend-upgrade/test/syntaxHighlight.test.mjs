import test from 'node:test';
import assert from 'node:assert/strict';
import { codeLanguageBadge, tokenizeCode } from '../src/components/syntaxHighlight.ts';

test('tokenizeCode highlights Python, Rust, TypeScript, and JSON losslessly', () => {
  const py = 'def greet(name):\n    # say hi\n    return "hi" + str(42)';
  const pyTokens = tokenizeCode(py, 'py');
  assert.equal(pyTokens.map(t => t.text).join(''), py);
  assert.ok(pyTokens.some(t => t.kind === 'keyword' && t.text === 'def'));
  assert.ok(pyTokens.some(t => t.kind === 'func' && t.text === 'greet'));
  assert.ok(pyTokens.some(t => t.kind === 'comment' && t.text === '# say hi'));
  assert.ok(pyTokens.some(t => t.kind === 'string' && t.text === '"hi"'));
  assert.ok(pyTokens.some(t => t.kind === 'number' && t.text === '42'));

  const rs = 'pub fn add(a: i32) -> i32 { a + 1 }';
  const rsTokens = tokenizeCode(rs, 'rs');
  assert.equal(rsTokens.map(t => t.text).join(''), rs);
  assert.ok(rsTokens.some(t => t.kind === 'keyword' && t.text === 'fn'));
  assert.ok(rsTokens.some(t => t.kind === 'type' && t.text === 'i32'));

  const js = '{"name": "kova", "count": 3}';
  const jsTokens = tokenizeCode(js, 'json');
  assert.equal(jsTokens.map(t => t.text).join(''), js);
  assert.ok(jsTokens.some(t => t.kind === 'prop' && t.text === '"name"'));
  assert.ok(jsTokens.some(t => t.kind === 'string' && t.text === '"kova"'));
  assert.ok(jsTokens.some(t => t.kind === 'number' && t.text === '3'));

  assert.equal(codeLanguageBadge('python')?.code, 'PY');
  assert.equal(codeLanguageBadge('rust')?.code, 'RS');
  assert.equal(codeLanguageBadge('tsx')?.code, 'TS');
});
