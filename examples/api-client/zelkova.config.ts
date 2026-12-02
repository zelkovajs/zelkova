import { defineConfig } from '@zelkovajs/core';

// A variable can override each value, for example ZELKOVA__SERVER__PUBLIC_URL.
export default defineConfig({
  server: { publicUrl: 'http://localhost:8080' },
});
