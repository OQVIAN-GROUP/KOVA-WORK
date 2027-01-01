import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('sidebar preserves navigation and mounts the context footer', () => {
  const sidebar = read('../src/Sidebar.tsx');
  const main = read('../src/main.tsx');
  const pages = main.match(/const pageIcons:.*?= \{([\s\S]*?)\n\};/)[1];
  for (const [, page] of pages.matchAll(/'([^']+)':/g)) {
    if (['KOVA Agent', 'Workspace settings', 'Recent', 'Connected', 'Groups', 'Operations'].includes(page)) continue;
    assert.ok(sidebar.includes("['" + page + "',"), page);
  }
  assert.match(sidebar, /id="sidebar-context"/);
  assert.match(main, /<Sidebar[\s\S]*?onSession=/);
  assert.match(sidebar, /className="ks-section ks-recent"/);
  assert.doesNotMatch(sidebar, /const chatLinks|row\('Memory'|\['Operations','activity'/);
  assert.match(main, /onProjectFile=[\s\S]*?openWorkbench\('files'\)/);
});

test('project tree uses the supplied animated menu and scoped membership', () => {
  const sidebar = read('../src/Sidebar.tsx');
  assert.match(sidebar, /<BranchedMenu[\s\S]*?rowHeight=\{36\}[\s\S]*?indent=\{40\}[\s\S]*?trunk=\{14\}[\s\S]*?radius=\{10\}[\s\S]*?drawDuration=\{400\}[\s\S]*?foldDuration=\{300\}/);
  assert.match(sidebar, /loadWorkspaceProjects\(workspaceId\)/);
  assert.doesNotMatch(sidebar, /snapshot\?\.workspaces \?\? \[\]\)\.map/);
  assert.match(read('../src/sidebar.css'), /prefers-reduced-motion: reduce/);
});

test('expanding project folders leaves the current chat untouched', () => {
  const sidebar = read('../src/Sidebar.tsx');
  const menu = sidebar.match(/<BranchedMenu[\s\S]*?\/>\s*:/)[0];
  assert.doesNotMatch(menu, /onToggle=|onNew|selectWorkspaceProject/);
  assert.match(menu, /onFile=\{openProjectFile\}/);
  assert.match(read('../src/ProjectDirectory.tsx'), /entry\.isDir \? setOpen\(value => !value\) : onFile\(root, entry\.path\)/);
});

test('sidebar aligns action labels and keeps the meter beside the profile when expanded', () => {
  const css = read('../src/sidebar.css');
  const rule = selector => css.split(selector + ' {')[1]?.split('}')[0] ?? '';
  const row = rule('.kova-sidebar .ks-row');
  assert.match(row, /display: flex/);
  assert.match(row, /justify-content: flex-start/);
  assert.match(row, /gap: 10px/);
  const footer = rule('.ks-footer');
  assert.match(footer, /display: flex/);
  assert.doesNotMatch(footer, /flex-direction: column/);
  assert.match(rule('.ks-footer .ks-profile'), /flex: 1/);
  assert.match(rule('.kova-sidebar[data-collapsed] .ks-footer'), /flex-direction: column/);
});
