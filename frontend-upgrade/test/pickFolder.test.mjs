import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function loadFolderHelpers() {
  const src = readFileSync(new URL('../src/folderPaths.ts', import.meta.url), 'utf8');
  const norm = src.match(/export function normalizeFolderPath[\s\S]*?\n\}/)?.[0];
  const find = src.match(/export function findMatchingFolder[\s\S]*?\n\}/)?.[0];
  assert.ok(norm && find, 'normalizeFolderPath and findMatchingFolder should be exported from folderPaths.ts');
  const js = `${norm}\n${find}`
    .replace(/export /g, '')
    .replace(/: readonly string\[\]/g, '')
    .replace(/: string \| undefined/g, '')
    .replace(/: string/g, '');
  return new Function(`${js}; return { normalizeFolderPath, findMatchingFolder };`)();
}

test('normalizeFolderPath and findMatchingFolder handle Windows verbatim prefixes and slashes (F14)', () => {
  const { normalizeFolderPath, findMatchingFolder } = loadFolderHelpers();
  assert.equal(normalizeFolderPath('\\\\?\\C:\\Users\\dev\\repo\\'), 'c:/users/dev/repo');
  assert.equal(normalizeFolderPath('C:/Users/dev/repo/'), 'c:/users/dev/repo');
  assert.equal(normalizeFolderPath('/home/dev/repo/'), '/home/dev/repo');
  assert.equal(
    findMatchingFolder(['\\\\?\\C:\\Users\\dev\\repo'], 'C:/Users/dev/repo/'),
    '\\\\?\\C:\\Users\\dev\\repo',
  );
  assert.equal(findMatchingFolder(['/home/dev/other'], '/home/dev/repo'), undefined);
});
