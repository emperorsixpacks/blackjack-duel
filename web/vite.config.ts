import { defineConfig } from 'vite';
import { resolve } from 'node:path';
export default defineConfig({
  root: 'web',
  build: { outDir: '../dist-web', emptyOutDir: true, rollupOptions: { input: { main: resolve(__dirname, 'index.html'), duel: resolve(__dirname, 'duel.html') } } },
  server: { port: 5173 },
});
