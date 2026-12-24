import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assistantSrc = path.resolve(__dirname, '../assistant/src');

export default defineConfig({
  base: '/ai-desk/',
  root: path.resolve(__dirname, 'app'),
  plugins: [react()],
  resolve: {
    alias: [
      { find: '@visuhive/assistant/protocol', replacement: path.join(assistantSrc, 'protocol/index.ts') },
      { find: '@visuhive/assistant/text-codec', replacement: path.join(assistantSrc, 'text-codec/index.ts') },
      { find: '@visuhive/assistant/markdown', replacement: path.join(assistantSrc, 'markdown/index.ts') },
      { find: '@visuhive/assistant', replacement: path.join(assistantSrc, 'index.ts') },
    ],
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/katex') || id.includes('node_modules/marked')) {
            return 'markdown-math';
          }
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'react-vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api/ai-desk': {
        target: 'http://127.0.0.1:8865',
        changeOrigin: false,
      },
    },
  },
});
