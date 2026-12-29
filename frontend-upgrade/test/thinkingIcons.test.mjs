import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('thinking indicators render the matching decorative icon and preserve activity text', async () => {
  const server = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, esbuild: { jsx: 'automatic' }, server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { KovaThinking } = await server.ssrLoadModule('/src/components/KovaThinking.tsx');
    const render = props => renderToStaticMarkup(createElement(KovaThinking, props));
    for (const compact of [false, true]) {
      const html = render({ compact, label: 'list_dir' });
      assert.match(html, /data-icon="chart"/);
      assert.match(html, /aria-hidden="true"/);
      assert.match(html, /Charting/);
      assert.match(html, /list_dir/);
      assert.match(html, /0s/);
      assert.equal(html.includes('kova-thinking-compact'), compact);
    }
    for (const [activityTool, icon] of [
      ['web_search', 'cloud'], ['web_fetch', 'cloud'], ['search_text', 'search'],
      ['list_dir', 'folder'], ['read_file', 'document'], ['write_file', 'pencil'],
      ['edit_file', 'pencil'], ['apply_patch', 'pencil'], ['run_command', 'terminal'],
      ['start_preview', 'monitor'],
    ]) {
      const html = render({ activity: 'Searching', activityTool });
      assert.ok(html.includes(`data-icon="${icon}"`), activityTool);
      assert.match(html, /Searching/);
    }
    for (const props of [
      { activity: 'Searching' },
      { activity: 'Searching', activityTool: 'unknown' },
      { label: 'web_search' },
    ]) {
      const html = render(props);
      if (props.activity) assert.doesNotMatch(html, /data-icon=/);
      else assert.match(html, /data-icon="chart"/);
    }
  } finally {
    await server.close();
  }
});
