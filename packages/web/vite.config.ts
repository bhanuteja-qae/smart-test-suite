import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Dev server proxies /api to the @sts/server process so the SPA can be served
 * from Vite while talking to the real backend on :3000. In production the
 * server serves ./dist directly, so no proxy is involved.
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        // SSE: never buffer or time out the /api/runs/:id/events stream.
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
});
