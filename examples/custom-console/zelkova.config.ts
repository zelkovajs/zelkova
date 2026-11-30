import { defineConfig } from '@zelkovajs/core';

// A variable can override each value, for example ZELKOVA__CONSOLE__ROOT.
export default defineConfig({
  server: { publicUrl: 'http://localhost:8080' },
  // `pnpm build` writes the console files into this directory. The web server serves
  // them in place of the built-in console.
  console: { root: 'console/dist' },
});
