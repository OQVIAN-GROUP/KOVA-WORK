import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const { version } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './',
  define: { __KOVA_APP_VERSION__: JSON.stringify(version) },
  plugins: [react()],
});
