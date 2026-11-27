import { defineConfig } from '@zelkovajs/core';

// A variable can override each value, for example ZELKOVA__APP__DB__HOST.
export default defineConfig({
  server: { publicUrl: 'http://localhost:8080' },
  app: {
    // The PostgreSQL database that holds the notes table of sql/notes.sql.
    db: { host: 'localhost', port: 5432, database: 'app', user: 'app_reader' },
    // The model ID of the vendor.
    model: 'claude-sonnet-5-5',
  },
});
