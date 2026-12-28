import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function vendorChunk(id) {
  if (!id.includes('node_modules')) return undefined;
  const path = id.replace(/\\/g, '/');
  if (
    path.includes('/node_modules/react/')
    || path.includes('/node_modules/react-dom/')
    || path.includes('/node_modules/scheduler/')
  ) {
    return 'react-vendor';
  }
  if (
    path.includes('/node_modules/motion/')
    || path.includes('/node_modules/motion-dom/')
    || path.includes('/node_modules/motion-utils/')
    || path.includes('/node_modules/framer-motion/')
  ) {
    return 'motion-vendor';
  }
  if (
    path.includes('/node_modules/@hugeicons/core-free-icons/')
    || path.includes('/node_modules/@hugeicons/react/')
  ) {
    return 'icons-vendor';
  }
  return undefined;
}

const { version } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './',
  define: { __KOVA_APP_VERSION__: JSON.stringify(version) },
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
});
