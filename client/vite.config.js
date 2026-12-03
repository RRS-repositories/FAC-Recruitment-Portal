import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // Scoring and AI detection live outside the client because the server
      // must run the same code, not a copy. See shared/README.md.
      '@shared': fileURLToPath(new URL('../shared', import.meta.url)),
    },
  },
  server: {
    // The client and API are same-origin in production (nginx serves the build
    // and proxies /api), so mirror that in dev and CORS never has to exist.
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.PORT || 5000}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks: { 'react-vendor': ['react', 'react-dom', 'react-router-dom'] },
        // An asset that is a JavaScript module keeps a .js name. The contract
        // PDF viewer loads pdf.js's worker by URL (`pdf.worker.min.mjs?url`)
        // as a module worker, and browsers refuse to run a module unless it is
        // served as JavaScript. Production nginx maps .js to JavaScript but
        // not .mjs, which it serves as application/octet-stream, so with its
        // own name the worker was refused and no contract PDF displayed. Same
        // bytes, different name: nothing depends on the server's MIME table.
        assetFileNames: (asset) =>
          /\.mjs$/i.test(asset.names?.[0] ?? asset.name ?? '')
            ? 'assets/[name]-[hash].js'
            : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
