import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The console is a static single-page app. The web server serves `dist/console` of
// the core package, and it sends the Content-Security-Policy `script-src 'self'`. So
// the build makes no inline script and loads nothing from a different origin.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@rjsf/validator-ajv8': fileURLToPath(new URL('./src/app/no-ajv.ts', import.meta.url)) },
  },
  build: {
    outDir: '../dist/console',
    emptyOutDir: true,
    // An inlined asset becomes a `data:` URL, and the policy `default-src 'self'` refuses it.
    assetsInlineLimit: 0,
    // React, TanStack and react-jsonschema-form make one bundle of about 600 kB.
    chunkSizeWarningLimit: 1_000,
  },
});
