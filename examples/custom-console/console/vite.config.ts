import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

// #region proxy
// The instance that `zelkova dev` runs. The dev server sends `/v1` and `/auth` to it,
// so the console and the API share one origin.
const instance = process.env['ZELKOVA_INSTANCE_URL'] ?? 'http://localhost:8080';

const devServer = {
  port: 5173,
  // The instance accepts a write only from an origin in `server.allowedOrigins`. A fixed
  // port keeps the origin of the dev server the same.
  strictPort: true,
  proxy: {
    '/v1': { target: instance },
    '/auth': { target: instance },
  },
};
// #endregion proxy

// #region build
// The web server sends the Content-Security-Policy `default-src 'self'; script-src 'self'`.
// So the build makes no inline script, and it loads nothing from a different origin.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: devServer,
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // An inlined asset becomes a `data:` URL, and the policy `default-src 'self'` refuses it.
    assetsInlineLimit: 0,
  },
});
// #endregion build
