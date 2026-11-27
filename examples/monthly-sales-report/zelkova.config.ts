import { defineConfig } from '@zelkovajs/core';

// A variable can override each value, for example ZELKOVA__APP__CRM__HOST.
export default defineConfig({
  server: { publicUrl: 'http://localhost:8080' },
  app: {
    // The PostgreSQL database that holds the sales table of sql/sales.sql.
    crm: { host: 'localhost', port: 5432, database: 'crm', user: 'crm_reader' },
    // The model ID of the vendor.
    model: 'claude-sonnet-5-5',
  },
});
