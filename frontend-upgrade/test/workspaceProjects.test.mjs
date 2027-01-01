import test from 'node:test';
import assert from 'node:assert/strict';
import { addWorkspaceProject, loadWorkspaceProject, loadWorkspaceProjects, migrateLegacyWorkspaceProject, selectWorkspaceProject } from '../src/workspaceProjects.ts';

function storage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

test('project membership and selection stay within the workspace', () => {
  const local = storage();
  addWorkspaceProject('company', 'C:/Work/Repo/', local);
  addWorkspaceProject('company', 'c:\\work\\repo', local);
  addWorkspaceProject('personal', '/home/me/other', local);
  addWorkspaceProject('company', '/home/me/new', local);
  assert.deepEqual(loadWorkspaceProjects('company', local), ['C:/Work/Repo/', '/home/me/new']);
  assert.deepEqual(loadWorkspaceProjects('personal', local), ['/home/me/other']);
  assert.equal(loadWorkspaceProject('company', local), '/home/me/new');
  assert.equal(selectWorkspaceProject('company', '/home/me/other', local), false);
  assert.equal(selectWorkspaceProject('company', 'c:/work/repo', local), true);
  assert.equal(loadWorkspaceProject('company', local), 'C:/Work/Repo/');
  assert.equal(loadWorkspaceProject('personal', local), '/home/me/other');
});

test('unknown workspaces and malformed storage do not inherit projects', () => {
  const local = storage();
  assert.deepEqual(loadWorkspaceProjects('unknown', local), []);
  assert.equal(selectWorkspaceProject('unknown', '/repo', local), false);
  addWorkspaceProject('bad id', '/repo', local);
  addWorkspaceProject('company', '  ', local);
  assert.deepEqual(loadWorkspaceProjects('company', local), []);
  const malformed = { getItem: () => '{', setItem: () => {} };
  assert.deepEqual(loadWorkspaceProjects('company', malformed), []);
});

test('legacy selected folder migrates into a workspace once canonical trust is available', () => {
  const values = new Map();
  values.set('kova-last-folder', 'C:/Work/Repo');
  const local = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };

  assert.deepEqual(migrateLegacyWorkspaceProject('company', ['\\\\?\\C:\\Work\\Repo'], local), ['\\\\?\\C:\\Work\\Repo']);
  assert.deepEqual(loadWorkspaceProjects('company', local), ['\\\\?\\C:\\Work\\Repo']);
  assert.equal(loadWorkspaceProject('company', local), '\\\\?\\C:\\Work\\Repo');
  assert.deepEqual(migrateLegacyWorkspaceProject('personal', ['\\\\?\\C:\\Work\\Repo'], local), []);
  assert.deepEqual(loadWorkspaceProjects('personal', local), []);
});
