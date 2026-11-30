import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

// The web server sends the Content-Security-Policy `default-src 'self'; script-src 'self'`.
// So the build makes no inline script, and it loads nothing from a different origin.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // An inlined asset becomes a `data:` URL, and the policy `default-src 'self'` refuses it.
    assetsInlineLimit: 0,
  },
});
